import { access, mkdir, readFile, realpath } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  AutoLearnConfig,
  AutoLearnLearner,
  AutoLearnProvider,
  CodexHook,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import { AppError, isNewerVersion, readObjectRecord, writeFileAtomically } from '@/shared/utils.js';

import { AUTO_LEARN_FILES, DEFAULT_QUIET_PERIOD_MS } from './auto-learn-hook.js';
import { sessionHookConfig } from './session-hook-config.service.js';

/**
 * How a session hook starts the script, by the platform and the runtime the
 * server runs on.
 *
 * - `nodeCommand`: text a POSIX shell runs ahead of the script's path. It
 *   starts Node, or the desktop app's program with the variable that makes it
 *   act as Node.
 * - `windowsNode`: the path of the Node program on Windows.
 * - `windowsDesktopRuntime`: the path of the desktop app's own program on
 *   Windows. It acts as Node only with a variable set, which no hook entry can
 *   do there: a launcher file next to the script sets it, and
 *   `commandProcessor`, the full path of cmd.exe, runs the launcher.
 */
type AutoLearnHookRuntime =
  | { nodeCommand: string }
  | { windowsNode: string }
  | { windowsDesktopRuntime: string; commandProcessor: string };

type AutoLearnDependencies = {
  /** Where the hook script's copy, its config, its queue and the proposals live. */
  dataDirectory: string;
  /** The instruction file a CLI loads for the user in every project. */
  userInstructionFile(provider: AutoLearnProvider): string;
  /** Each CLI's user-level hooks file and the event its session hook is registered under. */
  hookFile(provider: AutoLearnProvider): { filePath: string; event: string };
  /** The model catalog a provider's picker shows. */
  getModels(provider: AutoLearnProvider): Promise<ProviderModelsDefinition>;
  /** Program and leading arguments that start a provider's CLI; null when the server finds none. */
  resolveCommand(provider: AutoLearnProvider): string[] | null;
  /** How a hook starts the script on this platform and runtime. */
  hookRuntime: AutoLearnHookRuntime;
  /**
   * The version of the Claude Code this server starts. Null when the server
   * finds none on the machine, or reads no version from the one it finds. It
   * starts the CLI and holds the server until the CLI answers.
   */
  readClaudeVersion(): string | null;
  /** The hook script as JavaScript. */
  readHookScript(): Promise<string>;
  /** The hooks Codex itself lists for a directory. Rejects when Codex cannot be asked. */
  listCodexHooks(cwd: string): Promise<CodexHook[]>;
  /** Records the user's approval of one hook in Codex. */
  trustCodexHook(hook: Pick<CodexHook, 'key' | 'currentHash'>): Promise<void>;
};

/** What Settings shows for one CLI. */
type AutoLearnProviderStatus = {
  provider: AutoLearnProvider;
  /** False when the CLI's config directory is missing: the user has not set that CLI up. */
  available: boolean;
  hookInstalled: boolean;
  hookFilePath: string;
  /** The installed hook's command line, as the hooks file holds it. */
  hookCommand?: string;
  /**
   * Whether Codex will run the installed hook. Codex skips a user hook until
   * the user has approved it: `needed`. `unknown` when Codex could not be
   * asked. Claude Code has no such step, and its row carries no value.
   */
  approval?: 'approved' | 'needed' | 'unknown';
  /** Why the hooks file could not be read, or why a hook would not run on this machine. */
  error?: string;
};

type InstalledHook = NonNullable<Awaited<ReturnType<typeof sessionHookConfig.locate>>>;

type AutoLearnUpdate = {
  enabled?: boolean;
  learner?: AutoLearnLearner;
};

const AUTO_LEARN_PROVIDERS: AutoLearnProvider[] = ['claude', 'codex'];

const readErrorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const pathExists = (targetPath: string): Promise<boolean> => access(targetPath).then(() => true, () => false);

/**
 * Used by the Auto learn module as the script the service installs, and by
 * the hook's tests to run it: the hook script as JavaScript. A built server
 * has it compiled next to this file. A server run from source has only the
 * TypeScript, and Node removes its types.
 */
export async function readHookScript(): Promise<string> {
  const scriptBasePath = fileURLToPath(new URL('./auto-learn-hook', import.meta.url));
  try {
    return await readFile(`${scriptBasePath}.js`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  // Absent before Node 22.13.
  if (typeof nodeModule.stripTypeScriptTypes !== 'function') {
    throw new AppError('Auto learn needs a built server on this Node version. Run `npm run build:server` first.', {
      code: 'AUTO_LEARN_SCRIPT_UNAVAILABLE',
      statusCode: 409,
    });
  }
  return nodeModule.stripTypeScriptTypes(await readFile(`${scriptBasePath}.ts`, 'utf8'));
}

/**
 * The model a learner run by a CLI starts with: the smallest current one its
 * catalog offers. The learner reads a transcript and writes a short list.
 */
function pickDefaultModel(provider: AutoLearnProvider, catalog: ProviderModelsDefinition): string {
  const values = catalog.OPTIONS.map((option) => option.value);
  if (provider === 'codex') {
    // The names OpenAI gives its small tier.
    return values.find((value) => /luna|mini|nano/.test(value)) ?? catalog.DEFAULT;
  }

  // Ids a cloud platform lists for the account, such as Amazon Bedrock
  // inference profiles, are known to exist there. The newest Haiku among them
  // goes first, and rows of one release keep the catalog's order. Without
  // such rows the `haiku` alias is the CLI's own newest Haiku.
  const listedHaikus = values.flatMap((value, index) => {
    const version = value.match(/\banthropic\.claude-haiku-(\d+)-(\d+)/);
    return version ? [{ value, index, major: Number(version[1]), minor: Number(version[2]) }] : [];
  });
  listedHaikus.sort((left, right) => right.major - left.major || right.minor - left.minor || left.index - right.index);
  return listedHaikus[0]?.value ?? values.find((value) => value === 'haiku') ?? catalog.DEFAULT;
}

/**
 * The first Claude Code release that reads `args` in a hook entry and starts
 * the entry's program with no shell. An earlier release ignores the field and
 * hands `command` alone to a shell.
 */
const CLAUDE_EXEC_HOOK_VERSION = '2.1.139';

/**
 * The launcher of the desktop app on Windows: a batch file that makes the
 * program its first argument names act as Node, then starts the hook script
 * next to it with the two words and the input of the hook. cmd.exe reads a
 * batch file in the code page of its console, and a command line as Unicode:
 * the file holds ASCII alone, and the app's path reaches it as an argument.
 * `%~1` and `%~dp0` need the command extensions, which a machine can turn off.
 */
const WINDOWS_LAUNCHER = [
  '@echo off',
  'setlocal EnableExtensions',
  'set ELECTRON_RUN_AS_NODE=1',
  `"%~1" "%~dp0${AUTO_LEARN_FILES.script}" %2 %3`,
  '',
].join('\r\n');

/**
 * The first character of a Windows path that cmd.exe would not hand on as it
 * is, on the command line of a CLI's hook entry. Null when the path passes
 * unchanged.
 *
 * Inside quotes cmd.exe still replaces `%name%`, and `!name!` on a machine
 * with delayed expansion on. Codex's command quotes each path. Claude Code
 * quotes an argument that holds a space and passes any other bare: cmd.exe
 * splits a bare one at `&`, `,`, `;`, `=` and a parenthesis. Claude's command
 * line starts with `call`, which doubles a caret.
 */
function findCmdSpecialCharacter(provider: AutoLearnProvider, windowsPath: string): string | null {
  let special = /[%!]/;
  if (provider === 'claude') {
    special = windowsPath.includes(' ') ? /[%!^]/ : /[%!^&,;=()]/;
  }
  return windowsPath.match(special)?.[0] ?? null;
}

/**
 * Used by the Auto learn module to tell the service how hooks start the
 * script on the machine the server runs on, and by the service's tests.
 *
 * The desktop app's runtime is Electron, which acts as Node only while
 * `ELECTRON_RUN_AS_NODE` is set. A POSIX shell sets it in front of the
 * command. Windows has no one shell for both CLIs: the service builds each
 * entry from the program's path.
 */
export function resolveHookRuntime(host: {
  platform: NodeJS.Platform;
  /** The program the server runs on. */
  execPath: string;
  /** True when that program is the desktop app's own. */
  isDesktopApp: boolean;
  /** Names the Windows folder, which holds cmd.exe. */
  environment: NodeJS.ProcessEnv;
}): AutoLearnHookRuntime {
  if (host.platform !== 'win32') {
    return { nodeCommand: host.isDesktopApp ? `ELECTRON_RUN_AS_NODE=1 "${host.execPath}"` : `"${host.execPath}"` };
  }
  if (!host.isDesktopApp) {
    return { windowsNode: host.execPath };
  }
  return {
    windowsDesktopRuntime: host.execPath,
    // By its full path. A program named alone can be found in the session's folder first.
    commandProcessor: path.win32.join(host.environment.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
  };
}

/**
 * Creates the Auto learn workflows: reading the state Settings shows, turning
 * the session hooks on and off, and choosing the learner.
 *
 * "On" has no flag of its own. It is the hook entry in a CLI's hooks file:
 * an entry the user removes by hand reads as off.
 */
export function createAutoLearnService(dependencies: AutoLearnDependencies) {
  const scriptPath = path.join(dependencies.dataDirectory, AUTO_LEARN_FILES.script);
  const launcherPath = path.join(dependencies.dataDirectory, AUTO_LEARN_FILES.launcher);
  const configPath = path.join(dependencies.dataDirectory, AUTO_LEARN_FILES.config);
  // The script's path without its extension. The script and the launcher both start with it:
  // an entry is found by it, whichever of the two it names.
  const hookMarker = path.join(dependencies.dataDirectory, path.parse(AUTO_LEARN_FILES.script).name);

  /** The hook as its CLI's hooks file holds it. */
  const hookTarget = (provider: AutoLearnProvider) => {
    const hookFile = dependencies.hookFile(provider);
    const runtime = dependencies.hookRuntime;
    if ('nodeCommand' in runtime) {
      return { ...hookFile, command: `${runtime.nodeCommand} "${scriptPath}" hook ${provider}`, marker: hookMarker };
    }
    // Windows. Codex hands a hook command to cmd.exe inside one more pair of quotes, and cmd.exe takes
    // that pair off: each path keeps its own. Claude Code hands one to Git Bash, or to PowerShell
    // where Git Bash is missing, and no spelling runs in both: its entry names a program to start,
    // with no shell between.
    if ('windowsNode' in runtime) {
      return provider === 'codex'
        ? { ...hookFile, command: `"${runtime.windowsNode}" "${scriptPath}" hook codex`, marker: hookMarker }
        : { ...hookFile, command: runtime.windowsNode, args: [scriptPath, 'hook', 'claude'], marker: hookMarker };
    }
    // The desktop app: cmd.exe runs the launcher. A command line that starts with a quote and holds
    // more than two loses its first and its last in cmd.exe. Claude's starts with `call`.
    const { windowsDesktopRuntime: runtimePath, commandProcessor } = runtime;
    return provider === 'codex'
      ? { ...hookFile, command: `"${launcherPath}" "${runtimePath}" hook codex`, marker: hookMarker }
      : { ...hookFile, command: commandProcessor, args: ['/d', '/c', 'call', launcherPath, runtimePath, 'hook', 'claude'], marker: hookMarker };
  };

  // Reading the version holds the server until the CLI answers. It is read for the first status
  // that needs it, and again each time Auto learn is turned on.
  let claudeVersion: string | null | undefined;
  const readClaudeVersion = (again: boolean): string | null => {
    if (again || claudeVersion === undefined) {
      claudeVersion = dependencies.readClaudeVersion();
    }
    return claudeVersion;
  };

  /**
   * Why a CLI's hook would not run on this machine, or null. Asked before a
   * hook is written, and by Settings for a CLI that has none. `readVersionAgain`
   * asks Claude Code for its version once more: the user may have updated it.
   */
  const findHookObstacle = (provider: AutoLearnProvider, readVersionAgain = false): string | null => {
    const runtime = dependencies.hookRuntime;
    if ('nodeCommand' in runtime) {
      return null;
    }
    // The paths of the entry that cross a cmd.exe command line. Claude's entry for Node crosses none.
    const nodePaths = provider === 'codex' && 'windowsNode' in runtime ? [runtime.windowsNode, scriptPath] : [];
    const cmdPaths = 'windowsDesktopRuntime' in runtime ? [launcherPath, runtime.windowsDesktopRuntime] : nodePaths;
    for (const windowsPath of cmdPaths) {
      const special = findCmdSpecialCharacter(provider, windowsPath);
      if (special) {
        return `Auto learn cannot start its hook through "${windowsPath}": cmd.exe does not pass "${special}" on as it is.`;
      }
    }
    if (provider !== 'claude') {
      return null;
    }
    // A machine with no Claude Code of its own runs the one the server ships, a later release.
    const version = readClaudeVersion(readVersionAgain);
    return version && isNewerVersion(CLAUDE_EXEC_HOOK_VERSION, version)
      ? `Auto learn needs Claude Code ${CLAUDE_EXEC_HOOK_VERSION} or later on Windows, and the one this server starts is ${version}. Update Claude Code, then turn Auto learn off and on again.`
      : null;
  };

  const readConfig = async (): Promise<AutoLearnConfig> => {
    let stored: Record<string, unknown> | null = null;
    try {
      stored = readObjectRecord(JSON.parse(await readFile(configPath, 'utf8')));
    } catch {
      // No config yet, or an unreadable one: the defaults stand in.
    }
    const quietPeriodMs = Number(stored?.quietPeriodMs);
    const learner = readObjectRecord(stored?.learner);
    const hasLearner = AUTO_LEARN_PROVIDERS.includes(learner?.provider) && typeof learner?.model === 'string' && learner.model !== '';
    return {
      ...(hasLearner ? { learner: { provider: learner?.provider, model: learner?.model } } : {}),
      commands: { ...readObjectRecord(stored?.commands) },
      instructionFiles: { ...readObjectRecord(stored?.instructionFiles) },
      quietPeriodMs: Number.isFinite(quietPeriodMs) && quietPeriodMs >= 0 ? quietPeriodMs : DEFAULT_QUIET_PERIOD_MS,
    };
  };

  const writeConfig = async (config: AutoLearnConfig): Promise<void> => {
    // The directory also takes the proposals, which quote sessions: owner only.
    await mkdir(dependencies.dataDirectory, { recursive: true, mode: 0o700 });
    // A worker reads the config at the start of every pass. It finds the old one or the new one, never a part.
    await writeFileAtomically(configPath, `${JSON.stringify(config, null, 2)}\n`);
  };

  // The changes of this service run one after the other. Each reads a hooks file or the config,
  // decides on what it read, and writes: the startup refresh must not put back a hook that a
  // Settings request removed while the refresh was waiting.
  let lastChange: Promise<unknown> = Promise.resolve();
  const runExclusive = <Result>(change: () => Promise<Result>): Promise<Result> => {
    const result = lastChange.then(change, change);
    lastChange = result.catch(() => undefined);
    return result;
  };

  /** True when the CLI's config directory exists: the user has set that CLI up. */
  const isSetUp = (provider: AutoLearnProvider): Promise<boolean> => (
    pathExists(path.dirname(dependencies.hookFile(provider).filePath))
  );

  /**
   * The learner Auto learn starts with: the small model of the first CLI the
   * user has set up. With none set up it names Claude Code, for Settings to
   * show something.
   */
  const defaultLearner = async (): Promise<AutoLearnLearner> => {
    let provider: AutoLearnProvider = 'claude';
    for (const candidate of AUTO_LEARN_PROVIDERS) {
      if (await isSetUp(candidate)) {
        provider = candidate;
        break;
      }
    }
    return { provider, model: pickDefaultModel(provider, await dependencies.getModels(provider)) };
  };

  /**
   * Puts the current hook script and a complete config into the data
   * directory: a learner, the command line that starts each CLI, and the
   * user-level instruction file of each.
   */
  const prepareDataDirectory = async (): Promise<void> => {
    const config = await readConfig();
    config.learner ??= await defaultLearner();
    for (const provider of AUTO_LEARN_PROVIDERS) {
      config.instructionFiles[provider] = dependencies.userInstructionFile(provider);
      const command = dependencies.resolveCommand(provider);
      if (command) {
        config.commands[provider] = command;
      } else {
        delete config.commands[provider];
      }
    }
    await writeConfig(config);
    // The installed hooks name this file, and a CLI may start it at any moment.
    await writeFileAtomically(scriptPath, await dependencies.readHookScript());
    if ('windowsDesktopRuntime' in dependencies.hookRuntime) {
      await writeFileAtomically(launcherPath, WINDOWS_LAUNCHER);
    }
  };

  /**
   * Auto learn's Codex hook as Codex's own inventory lists it. Codex keys a
   * hook by its file, its event and its two positions in the file. Null when
   * Codex does not list it.
   */
  const findCodexHook = async (installed: InstalledHook): Promise<CodexHook | null> => {
    const target = hookTarget('codex');
    const resolvedFilePath = await realpath(target.filePath).catch(() => target.filePath);
    const keyEnding = `:${installed.groupIndex}:${installed.handlerIndex}`;
    const hooks = await dependencies.listCodexHooks(path.dirname(target.filePath));
    return hooks.find((hook) => (
      hook.eventName.toLowerCase() === target.event.toLowerCase()
      && (hook.sourcePath === target.filePath || hook.sourcePath === resolvedFilePath)
      && hook.key.endsWith(keyEnding)
    )) ?? null;
  };

  const readCodexApproval = async (installed: InstalledHook): Promise<AutoLearnProviderStatus['approval']> => {
    try {
      const trustStatus = (await findCodexHook(installed))?.trustStatus;
      if (trustStatus === 'trusted' || trustStatus === 'managed') {
        return 'approved';
      }
      return trustStatus === 'untrusted' || trustStatus === 'modified' ? 'needed' : 'unknown';
    } catch {
      // A Codex that cannot be started, or one without this API: Settings
      // falls back to pointing at Codex's own review screen.
      return 'unknown';
    }
  };

  const readProviderStatus = async (provider: AutoLearnProvider): Promise<AutoLearnProviderStatus> => {
    const target = hookTarget(provider);
    const status: AutoLearnProviderStatus = {
      provider,
      available: await isSetUp(provider),
      hookInstalled: false,
      hookFilePath: target.filePath,
    };
    try {
      const installed = await sessionHookConfig.locate(target);
      if (installed) {
        status.hookInstalled = true;
        status.hookCommand = installed.command;
        if (provider === 'codex') {
          status.approval = await readCodexApproval(installed);
        }
      } else if (status.available) {
        const obstacle = findHookObstacle(provider);
        if (obstacle) {
          status.error = obstacle;
        }
      }
    } catch (error) {
      status.error = readErrorMessage(error);
    }
    return status;
  };

  const getStatus = async () => {
    const config = await readConfig();
    const providers = await Promise.all(AUTO_LEARN_PROVIDERS.map((provider) => readProviderStatus(provider)));
    return {
      enabled: providers.some((provider) => provider.hookInstalled),
      /** The model that analyses every session, and the CLI that runs it. */
      learner: config.learner ?? await defaultLearner(),
      providers,
    };
  };

  /** Stores the learner the user picked: a model of the catalog of a CLI that is set up. */
  const saveLearner = async (learner: AutoLearnLearner): Promise<void> => {
    if (!AUTO_LEARN_PROVIDERS.includes(learner.provider) || !await isSetUp(learner.provider)) {
      throw new AppError(`${learner.provider} is not set up on this machine and cannot run the learner`, {
        code: 'AUTO_LEARN_LEARNER_UNAVAILABLE',
        statusCode: 400,
      });
    }
    const catalog = await dependencies.getModels(learner.provider);
    if (!catalog.OPTIONS.some((option) => option.value === learner.model)) {
      throw new AppError(`"${learner.model}" is not a model of the ${learner.provider} catalog`, {
        code: 'AUTO_LEARN_MODEL_UNKNOWN',
        statusCode: 400,
      });
    }
    const config = await readConfig();
    config.learner = { provider: learner.provider, model: learner.model };
    await writeConfig(config);
  };

  /** Registers the hook with every CLI the user has set up. One CLI's broken hooks file does not hold back the other. */
  const installHooks = async (): Promise<void> => {
    await prepareDataDirectory();
    const failures: string[] = [];
    let installed = 0;
    for (const provider of AUTO_LEARN_PROVIDERS) {
      const target = hookTarget(provider);
      if (!await pathExists(path.dirname(target.filePath))) {
        continue;
      }
      const obstacle = findHookObstacle(provider, true);
      if (obstacle) {
        failures.push(obstacle);
        continue;
      }
      try {
        await sessionHookConfig.install(target);
        installed += 1;
      } catch (error) {
        failures.push(readErrorMessage(error));
      }
    }
    if (installed === 0) {
      throw new AppError(
        // Two CLIs refused for one reason give it once.
        [...new Set(failures)].join(' ') || 'Auto learn found no Claude Code or Codex configuration to add its hook to.',
        { code: 'AUTO_LEARN_HOOK_NOT_INSTALLED', statusCode: 409 },
      );
    }
  };

  const removeHooks = async (): Promise<void> => {
    const failures: string[] = [];
    for (const provider of AUTO_LEARN_PROVIDERS) {
      try {
        await sessionHookConfig.remove(hookTarget(provider));
      } catch (error) {
        failures.push(readErrorMessage(error));
      }
    }
    if (failures.length > 0) {
      throw new AppError(failures.join(' '), { code: 'AUTO_LEARN_HOOK_NOT_REMOVED', statusCode: 409 });
    }
  };

  return {
    getStatus,

    /** Applies a Settings change and returns the state it leaves. */
    update(update: AutoLearnUpdate) {
      return runExclusive(async () => {
        if (update.learner) {
          await saveLearner(update.learner);
        }
        if (update.enabled === true) {
          await installHooks();
        } else if (update.enabled === false) {
          await removeHooks();
        }
        return getStatus();
      });
    },

    /**
     * Records the user's approval of the session hook in Codex and returns
     * the state it leaves. Codex computes the hash that stands for the hook,
     * and writes its own config.
     */
    async approveCodexHook() {
      const installed = await sessionHookConfig.locate(hookTarget('codex'));
      const hook = installed ? await findCodexHook(installed) : null;
      if (!hook) {
        throw new AppError('Codex does not list the Auto learn hook. Turn Auto learn on first.', {
          code: 'AUTO_LEARN_HOOK_NOT_LISTED',
          statusCode: 409,
        });
      }
      if (hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified') {
        await dependencies.trustCodexHook({ key: hook.key, currentHash: hook.currentHash });
      }
      return getStatus();
    },

    /**
     * Brings an enabled install up to date at server start: the script copy
     * follows the running build, and the hook commands follow the Node binary
     * and the CLI installs the server runs now. Does nothing while Auto learn
     * is off.
     */
    refreshInstalledHooks(): Promise<void> {
      return runExclusive(async () => {
        const installedProviders: AutoLearnProvider[] = [];
        for (const provider of AUTO_LEARN_PROVIDERS) {
          // A hooks file that cannot be read holds no hook this server can refresh.
          if (await sessionHookConfig.isInstalled(hookTarget(provider)).catch(() => false)) {
            installedProviders.push(provider);
          }
        }
        if (installedProviders.length === 0) {
          return;
        }
        await prepareDataDirectory();
        for (const provider of installedProviders) {
          // An entry this server has no working replacement for stays as it is.
          if (!findHookObstacle(provider)) {
            await sessionHookConfig.install(hookTarget(provider));
          }
        }
      });
    },
  };
}
