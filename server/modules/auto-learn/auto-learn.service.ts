import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AutoLearnConfig, AutoLearnProvider, CodexHook, ProviderModelsDefinition } from '@/shared/types.js';
import { AppError, readObjectRecord } from '@/shared/utils.js';

import { AUTO_LEARN_FILES, DEFAULT_QUIET_PERIOD_MS } from './auto-learn-hook.js';
import { sessionHookConfig } from './session-hook-config.service.js';

type AutoLearnDependencies = {
  /** Where the hook script's copy, its config, its queue and the review file live. */
  dataDirectory: string;
  /** Each CLI's user-level hooks file and the event its session hook is registered under. */
  hookFile(provider: AutoLearnProvider): { filePath: string; event: string };
  /** The model catalog a provider's picker shows. */
  getModels(provider: AutoLearnProvider): Promise<ProviderModelsDefinition>;
  /** Program and leading arguments that start a provider's CLI; null when the server finds none. */
  resolveCommand(provider: AutoLearnProvider): string[] | null;
  /** Shell text that runs a script under Node, ahead of the script's path. */
  nodeCommand: string;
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
  /** The model that analyses this CLI's sessions. */
  model: string;
  /** Why the hooks file could not be read. */
  error?: string;
};

type InstalledHook = NonNullable<Awaited<ReturnType<typeof sessionHookConfig.locate>>>;

type AutoLearnUpdate = {
  enabled?: boolean;
  models?: Partial<Record<AutoLearnProvider, string>>;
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
 * The model a CLI's learner starts with: the smallest current one its catalog
 * offers, since the learner reads a transcript and writes a short list.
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
 * Creates the Auto learn workflows: reading the state Settings shows, turning
 * the session hooks on and off, and choosing the learner models.
 *
 * "On" has no flag of its own. It is the hook entry in a CLI's hooks file, so
 * an entry the user removes by hand reads as off.
 */
export function createAutoLearnService(dependencies: AutoLearnDependencies) {
  const scriptPath = path.join(dependencies.dataDirectory, AUTO_LEARN_FILES.script);
  const configPath = path.join(dependencies.dataDirectory, AUTO_LEARN_FILES.config);

  /** The hook as its CLI's hooks file holds it. The script's path identifies the entry. */
  const hookTarget = (provider: AutoLearnProvider) => ({
    ...dependencies.hookFile(provider),
    command: `${dependencies.nodeCommand} "${scriptPath}" hook ${provider}`,
    marker: scriptPath,
  });

  const readConfig = async (): Promise<AutoLearnConfig> => {
    let stored: Record<string, unknown> | null = null;
    try {
      stored = readObjectRecord(JSON.parse(await readFile(configPath, 'utf8')));
    } catch {
      // No config yet, or an unreadable one: the defaults stand in.
    }
    const quietPeriodMs = Number(stored?.quietPeriodMs);
    return {
      models: { ...readObjectRecord(stored?.models) },
      commands: { ...readObjectRecord(stored?.commands) },
      quietPeriodMs: Number.isFinite(quietPeriodMs) && quietPeriodMs >= 0 ? quietPeriodMs : DEFAULT_QUIET_PERIOD_MS,
    };
  };

  const writeConfig = async (config: AutoLearnConfig): Promise<void> => {
    // The directory also takes the review file, which quotes sessions: owner only.
    await mkdir(dependencies.dataDirectory, { recursive: true, mode: 0o700 });
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  };

  const defaultModel = async (provider: AutoLearnProvider): Promise<string> => (
    pickDefaultModel(provider, await dependencies.getModels(provider))
  );

  /**
   * Puts the current hook script and a complete config into the data
   * directory: a model for every CLI, and the command line that starts it.
   */
  const prepareDataDirectory = async (): Promise<void> => {
    const config = await readConfig();
    for (const provider of AUTO_LEARN_PROVIDERS) {
      config.models[provider] ??= await defaultModel(provider);
      const command = dependencies.resolveCommand(provider);
      if (command) {
        config.commands[provider] = command;
      } else {
        delete config.commands[provider];
      }
    }
    await writeConfig(config);
    await writeFile(scriptPath, await dependencies.readHookScript());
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

  const readProviderStatus = async (
    provider: AutoLearnProvider,
    config: AutoLearnConfig,
  ): Promise<AutoLearnProviderStatus> => {
    const target = hookTarget(provider);
    const status: AutoLearnProviderStatus = {
      provider,
      available: await pathExists(path.dirname(target.filePath)),
      hookInstalled: false,
      hookFilePath: target.filePath,
      model: config.models[provider] ?? await defaultModel(provider),
    };
    try {
      const installed = await sessionHookConfig.locate(target);
      if (installed) {
        status.hookInstalled = true;
        status.hookCommand = installed.command;
        if (provider === 'codex') {
          status.approval = await readCodexApproval(installed);
        }
      }
    } catch (error) {
      status.error = readErrorMessage(error);
    }
    return status;
  };

  const getStatus = async () => {
    const config = await readConfig();
    const providers = await Promise.all(AUTO_LEARN_PROVIDERS.map((provider) => readProviderStatus(provider, config)));
    return {
      enabled: providers.some((provider) => provider.hookInstalled),
      reviewFilePath: path.join(dependencies.dataDirectory, AUTO_LEARN_FILES.review),
      providers,
    };
  };

  const saveModels = async (models: NonNullable<AutoLearnUpdate['models']>): Promise<void> => {
    const config = await readConfig();
    for (const provider of AUTO_LEARN_PROVIDERS) {
      const model = models[provider];
      if (model === undefined) {
        continue;
      }
      const catalog = await dependencies.getModels(provider);
      if (!catalog.OPTIONS.some((option) => option.value === model)) {
        throw new AppError(`"${model}" is not a model of the ${provider} catalog`, {
          code: 'AUTO_LEARN_MODEL_UNKNOWN',
          statusCode: 400,
        });
      }
      config.models[provider] = model;
    }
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
      try {
        await sessionHookConfig.install(target);
        installed += 1;
      } catch (error) {
        failures.push(readErrorMessage(error));
      }
    }
    if (installed === 0) {
      throw new AppError(
        failures.join(' ') || 'Auto learn found no Claude Code or Codex configuration to add its hook to.',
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
    async update(update: AutoLearnUpdate) {
      if (update.models) {
        await saveModels(update.models);
      }
      if (update.enabled === true) {
        await installHooks();
      } else if (update.enabled === false) {
        await removeHooks();
      }
      return getStatus();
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
    async refreshInstalledHooks(): Promise<void> {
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
        await sessionHookConfig.install(hookTarget(provider));
      }
    },
  };
}
