import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { AutoLearnProvider, ProviderModelsDefinition } from '@/shared/types.js';

import { createAutoLearnService } from '../auto-learn.service.js';

const catalog = (values: string[], defaultValue = values[0]): ProviderModelsDefinition => ({
  OPTIONS: values.map((value) => ({ value, label: value })),
  DEFAULT: defaultValue,
});

const BUILT_IN_CLAUDE = catalog(['default', 'sonnet', 'haiku', 'claude-haiku-5-5']);
const BEDROCK_CLAUDE = catalog([
  'default',
  'haiku',
  'global.anthropic.claude-opus-5-5',
  'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  'global.anthropic.claude-haiku-5-5',
  'us.anthropic.claude-haiku-5-5',
]);
const BUILT_IN_CODEX = catalog(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna', 'gpt-5.6-sol'], 'gpt-5.6-sol');

/** A home with the config directories of the named CLIs, and a service wired to it. */
async function setup(options: {
  clis?: AutoLearnProvider[];
  catalogs?: Partial<Record<AutoLearnProvider, ProviderModelsDefinition>>;
  /** Stands in for a Codex that cannot be asked for its hooks. */
  codexUnavailable?: boolean;
  /** How long reading the hook script takes: the time a refresh spends between looking and writing. */
  scriptDelayMs?: number;
  /** The desktop app's program on Windows: hooks then start the script through a launcher file. */
  windowsDesktopRuntime?: string;
} = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'auto-learn-service-'));
  const hookFiles: Record<AutoLearnProvider, { filePath: string; event: string }> = {
    claude: { filePath: path.join(home, '.claude', 'settings.json'), event: 'SessionEnd' },
    codex: { filePath: path.join(home, '.codex', 'hooks.json'), event: 'Stop' },
  };
  for (const cli of options.clis ?? ['claude', 'codex']) {
    await mkdir(path.dirname(hookFiles[cli].filePath), { recursive: true });
  }
  const dataDirectory = path.join(home, '.cloudcli', 'auto-learn');
  const catalogs = { claude: BUILT_IN_CLAUDE, codex: BUILT_IN_CODEX, ...options.catalogs };
  const catalogRequests: AutoLearnProvider[] = [];
  const approvals: { key: string; currentHash: string }[] = [];
  const instructionFiles: Record<AutoLearnProvider, string> = {
    claude: path.join(home, '.claude', 'CLAUDE.md'),
    codex: path.join(home, '.codex', 'AGENTS.md'),
  };
  const service = createAutoLearnService({
    dataDirectory,
    userInstructionFile: (provider) => instructionFiles[provider],
    hookFile: (provider) => hookFiles[provider],
    getModels: async (provider) => {
      catalogRequests.push(provider);
      return catalogs[provider];
    },
    resolveCommand: (provider) => (provider === 'claude' ? ['/opt/claude'] : null),
    hookRuntime: options.windowsDesktopRuntime
      ? { windowsDesktopRuntime: options.windowsDesktopRuntime }
      : { nodeCommand: '"/usr/bin/node"' },
    readHookScript: async () => {
      await new Promise((resolve) => setTimeout(resolve, options.scriptDelayMs ?? 0));
      return '// hook script\n';
    },
    // Codex's inventory: every Stop hook of the hooks file under its positional
    // key, untrusted until that key has been approved.
    listCodexHooks: async () => {
      if (options.codexUnavailable) {
        throw new Error('codex app-server exited');
      }
      const { hooks } = JSON.parse(await readFile(hookFiles.codex.filePath, 'utf8'));
      return (hooks?.Stop ?? []).flatMap((group: { hooks: unknown[] }, groupIndex: number) => (
        group.hooks.map((_hook, handlerIndex) => {
          const key = `${hookFiles.codex.filePath}:stop:${groupIndex}:${handlerIndex}`;
          return {
            key,
            currentHash: `sha256:${groupIndex}-${handlerIndex}`,
            trustStatus: approvals.some((approval) => approval.key === key) ? 'trusted' : 'untrusted',
            eventName: 'stop',
            sourcePath: hookFiles.codex.filePath,
          };
        })
      ));
    },
    trustCodexHook: async (hook) => {
      approvals.push(hook);
    },
  });
  return {
    service,
    hookFiles,
    instructionFiles,
    dataDirectory,
    catalogRequests,
    approvals,
    readJson: async (filePath: string) => JSON.parse(await readFile(filePath, 'utf8')),
    cleanup: () => rm(home, { recursive: true, force: true }),
  };
}

test('status is off with a default learner before anything is written', async () => {
  const { service, dataDirectory, cleanup } = await setup();
  try {
    const status = await service.getStatus();
    assert.equal(status.enabled, false);
    assert.deepEqual(status.learner, { provider: 'claude', model: 'haiku' });
    assert.deepEqual(
      status.providers.map(({ provider, available, hookInstalled }) => ({ provider, available, hookInstalled })),
      [
        { provider: 'claude', available: true, hookInstalled: false },
        { provider: 'codex', available: true, hookInstalled: false },
      ],
    );
    await assert.rejects(readFile(path.join(dataDirectory, 'config.json')), { code: 'ENOENT' });
  } finally {
    await cleanup();
  }
});

test('the Claude default is the newest Haiku a cloud platform lists, ahead of the alias', async () => {
  const { service, cleanup } = await setup({ catalogs: { claude: BEDROCK_CLAUDE } });
  try {
    const { learner } = await service.getStatus();
    assert.deepEqual(learner, { provider: 'claude', model: 'global.anthropic.claude-haiku-5-5' });
  } finally {
    await cleanup();
  }
});

test('the default learner is the small model of the first CLI that is set up', async () => {
  const { service, cleanup } = await setup({ clis: ['codex'] });
  try {
    const { learner } = await service.getStatus();
    assert.deepEqual(learner, { provider: 'codex', model: 'gpt-6-luna' });
  } finally {
    await cleanup();
  }
});

test('a catalog without a small model falls back to its default', async () => {
  const catalogs = { claude: catalog(['my-model', 'other']), codex: catalog(['openai.gpt-6-astra', 'openai.gpt-6.1-sol']) };
  const both = await setup({ catalogs });
  const codexOnly = await setup({ clis: ['codex'], catalogs });
  try {
    assert.deepEqual((await both.service.getStatus()).learner, { provider: 'claude', model: 'my-model' });
    assert.deepEqual((await codexOnly.service.getStatus()).learner, { provider: 'codex', model: 'openai.gpt-6-astra' });
  } finally {
    await both.cleanup();
    await codexOnly.cleanup();
  }
});

test('turning it on installs the hook for each CLI and writes the script and its config', async () => {
  const { service, hookFiles, instructionFiles, dataDirectory, readJson, cleanup } = await setup();
  try {
    const status = await service.update({ enabled: true });
    assert.equal(status.enabled, true);
    assert.deepEqual(status.providers.map((provider) => provider.hookInstalled), [true, true]);

    const scriptPath = path.join(dataDirectory, 'session-hook.mjs');
    assert.deepEqual((await readJson(hookFiles.claude.filePath)).hooks.SessionEnd, [
      { hooks: [{ type: 'command', command: `"/usr/bin/node" "${scriptPath}" hook claude` }] },
    ]);
    assert.deepEqual((await readJson(hookFiles.codex.filePath)).hooks.Stop, [
      { hooks: [{ type: 'command', command: `"/usr/bin/node" "${scriptPath}" hook codex` }] },
    ]);
    assert.equal(await readFile(scriptPath, 'utf8'), '// hook script\n');
    // The proposals quote sessions, and their directory is the owner's alone. Windows has no such permission bits.
    if (process.platform !== 'win32') {
      assert.equal((await stat(dataDirectory)).mode & 0o777, 0o700);
    }
    assert.deepEqual(await readJson(path.join(dataDirectory, 'config.json')), {
      learner: { provider: 'claude', model: 'haiku' },
      commands: { claude: ['/opt/claude'] },
      instructionFiles,
      quietPeriodMs: 300_000,
    });
    // Both files were replaced through a temporary file, and none is left.
    assert.deepEqual((await readdir(dataDirectory)).sort(), ['config.json', 'session-hook.mjs']);
  } finally {
    await cleanup();
  }
});

test('the desktop app on Windows starts the script through a launcher that makes its own program act as Node', async () => {
  const { service, hookFiles, dataDirectory, readJson, cleanup } = await setup({
    windowsDesktopRuntime: 'C:\\Users\\Jo 100%\\AppData\\Local\\Programs\\CloudCLI\\CloudCLI.exe',
  });
  const launcherPath = path.join(dataDirectory, 'session-hook.cmd');
  try {
    const status = await service.update({ enabled: true });
    assert.deepEqual(status.providers.map((provider) => provider.hookInstalled), [true, true]);

    // A batch file: the variable, then the app's program with the script next to the launcher and the hook's arguments.
    assert.equal(await readFile(launcherPath, 'utf8'), [
      '@echo off',
      'set ELECTRON_RUN_AS_NODE=1',
      '"C:\\Users\\Jo 100%%\\AppData\\Local\\Programs\\CloudCLI\\CloudCLI.exe" "%~dp0session-hook.mjs" %*',
      '',
    ].join('\r\n'));

    // Claude Code starts cmd.exe itself, with no shell between. Codex hands its command to cmd.exe.
    assert.deepEqual((await readJson(hookFiles.claude.filePath)).hooks.SessionEnd, [
      { hooks: [{ type: 'command', command: 'cmd.exe', args: ['/d', '/c', launcherPath, 'hook', 'claude'] }] },
    ]);
    assert.deepEqual((await readJson(hookFiles.codex.filePath)).hooks.Stop, [
      { hooks: [{ type: 'command', command: `"${launcherPath}" hook codex` }] },
    ]);
    assert.equal(status.providers[1].hookCommand, `"${launcherPath}" hook codex`);
    assert.equal(status.providers[1].approval, 'needed');

    const disabled = await service.update({ enabled: false });
    assert.equal(disabled.enabled, false);
    assert.deepEqual(await readJson(hookFiles.claude.filePath), {});
    assert.deepEqual(await readJson(hookFiles.codex.filePath), {});
  } finally {
    await cleanup();
  }
});

test('a hook another install of the app wrote is found and replaced, whichever file it names', async () => {
  const { service, hookFiles, dataDirectory, readJson, cleanup } = await setup();
  const launcherPath = path.join(dataDirectory, 'session-hook.cmd');
  try {
    // The desktop app wrote both entries. This server starts the script with Node.
    await writeFile(hookFiles.claude.filePath, JSON.stringify({
      hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'cmd.exe', args: ['/d', '/c', launcherPath, 'hook', 'claude'] }] }] },
    }));
    await writeFile(hookFiles.codex.filePath, JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: `"${launcherPath}" hook codex` }] }] },
    }));
    assert.equal((await service.getStatus()).enabled, true);

    await service.refreshInstalledHooks();
    const scriptPath = path.join(dataDirectory, 'session-hook.mjs');
    assert.deepEqual((await readJson(hookFiles.claude.filePath)).hooks.SessionEnd, [
      { hooks: [{ type: 'command', command: `"/usr/bin/node" "${scriptPath}" hook claude` }] },
    ]);
    assert.deepEqual((await readJson(hookFiles.codex.filePath)).hooks.Stop, [
      { hooks: [{ type: 'command', command: `"/usr/bin/node" "${scriptPath}" hook codex` }] },
    ]);
  } finally {
    await cleanup();
  }
});

test('turning it off removes the hooks and keeps the chosen learner', async () => {
  const { service, hookFiles, dataDirectory, readJson, cleanup } = await setup();
  try {
    await service.update({ enabled: true, learner: { provider: 'codex', model: 'gpt-6.1-sol' } });
    const status = await service.update({ enabled: false });

    assert.equal(status.enabled, false);
    assert.deepEqual(status.learner, { provider: 'codex', model: 'gpt-6.1-sol' });
    assert.deepEqual(await readJson(hookFiles.claude.filePath), {});
    assert.deepEqual(await readJson(hookFiles.codex.filePath), {});
    assert.deepEqual((await readJson(path.join(dataDirectory, 'config.json'))).learner, { provider: 'codex', model: 'gpt-6.1-sol' });
  } finally {
    await cleanup();
  }
});

test('a CLI the user has not set up gets no hooks file', async () => {
  const { service, hookFiles, cleanup } = await setup({ clis: ['codex'] });
  try {
    const status = await service.update({ enabled: true });
    assert.equal(status.enabled, true);
    assert.deepEqual(
      status.providers.map(({ available, hookInstalled }) => ({ available, hookInstalled })),
      [{ available: false, hookInstalled: false }, { available: true, hookInstalled: true }],
    );
    await assert.rejects(readFile(hookFiles.claude.filePath), { code: 'ENOENT' });
  } finally {
    await cleanup();
  }
});

test('turning it on with no CLI set up fails and says so', async () => {
  const { service, cleanup } = await setup({ clis: [] });
  try {
    await assert.rejects(service.update({ enabled: true }), { code: 'AUTO_LEARN_HOOK_NOT_INSTALLED', statusCode: 409 });
  } finally {
    await cleanup();
  }
});

test('a broken hooks file of one CLI is reported and does not hold back the other', async () => {
  const { service, hookFiles, cleanup } = await setup();
  try {
    await writeFile(hookFiles.codex.filePath, '{ broken');
    const status = await service.update({ enabled: true });

    assert.equal(status.enabled, true);
    assert.equal(status.providers[0].hookInstalled, true);
    assert.equal(status.providers[1].hookInstalled, false);
    assert.match(status.providers[1].error ?? '', /is not valid JSON/);
    assert.equal(await readFile(hookFiles.codex.filePath, 'utf8'), '{ broken');
  } finally {
    await cleanup();
  }
});

test('a learner change is checked against its CLI\'s catalog and leaves the hooks file alone', async () => {
  const { service, hookFiles, cleanup } = await setup();
  try {
    await service.update({ enabled: true });
    const before = await readFile(hookFiles.claude.filePath, 'utf8');

    await assert.rejects(service.update({ learner: { provider: 'claude', model: 'gpt-6-luna' } }), {
      code: 'AUTO_LEARN_MODEL_UNKNOWN',
      statusCode: 400,
    });
    const status = await service.update({ learner: { provider: 'codex', model: 'gpt-6-astra' } });

    assert.deepEqual(status.learner, { provider: 'codex', model: 'gpt-6-astra' });
    assert.equal(await readFile(hookFiles.claude.filePath, 'utf8'), before);
  } finally {
    await cleanup();
  }
});

test('a learner of a CLI that is not set up is refused', async () => {
  const { service, cleanup } = await setup({ clis: ['claude'] });
  try {
    await assert.rejects(service.update({ learner: { provider: 'codex', model: 'gpt-6-luna' } }), {
      code: 'AUTO_LEARN_LEARNER_UNAVAILABLE',
      statusCode: 400,
    });
    assert.deepEqual((await service.getStatus()).learner, { provider: 'claude', model: 'haiku' });
  } finally {
    await cleanup();
  }
});

test('the Codex row needs approval until Codex trusts the hook, and the approval carries Codex\'s own hash', async () => {
  const { service, hookFiles, dataDirectory, approvals, cleanup } = await setup();
  try {
    // Another hook already sits under the event: Auto learn's is the second group.
    await writeFile(hookFiles.codex.filePath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }));
    const enabled = await service.update({ enabled: true });
    const [claude, codex] = enabled.providers;

    assert.equal(claude.approval, undefined);
    assert.equal(claude.hookCommand, `"/usr/bin/node" "${path.join(dataDirectory, 'session-hook.mjs')}" hook claude`);
    assert.equal(codex.approval, 'needed');
    assert.equal(codex.hookCommand, `"/usr/bin/node" "${path.join(dataDirectory, 'session-hook.mjs')}" hook codex`);

    const approved = await service.approveCodexHook();
    assert.equal(approved.providers[1].approval, 'approved');
    assert.deepEqual(approvals, [{ key: `${hookFiles.codex.filePath}:stop:1:0`, currentHash: 'sha256:1-0' }]);

    // An approved hook is left alone.
    await service.approveCodexHook();
    assert.equal(approvals.length, 1);
  } finally {
    await cleanup();
  }
});

test('a Codex that cannot be asked leaves the approval unknown and the rest of the status intact', async () => {
  const { service, cleanup } = await setup({ codexUnavailable: true });
  try {
    const status = await service.update({ enabled: true });
    assert.equal(status.enabled, true);
    assert.equal(status.providers[1].hookInstalled, true);
    assert.equal(status.providers[1].approval, 'unknown');
    await assert.rejects(service.approveCodexHook(), /codex app-server exited/);
  } finally {
    await cleanup();
  }
});

test('approving is refused while Codex has no Auto learn hook', async () => {
  const { service, approvals, cleanup } = await setup();
  try {
    await assert.rejects(service.approveCodexHook(), { code: 'AUTO_LEARN_HOOK_NOT_LISTED', statusCode: 409 });
    assert.deepEqual(approvals, []);
  } finally {
    await cleanup();
  }
});

test('the startup refresh does nothing while off and rewrites the script while on', async () => {
  const { service, dataDirectory, catalogRequests, cleanup } = await setup();
  const scriptPath = path.join(dataDirectory, 'session-hook.mjs');
  try {
    await service.refreshInstalledHooks();
    await assert.rejects(readFile(scriptPath), { code: 'ENOENT' });
    // A server start with Auto learn off asks no provider for its models.
    assert.deepEqual(catalogRequests, []);

    await service.update({ enabled: true });
    await writeFile(scriptPath, '// stale\n');
    await service.refreshInstalledHooks();
    assert.equal(await readFile(scriptPath, 'utf8'), '// hook script\n');
  } finally {
    await cleanup();
  }
});

test('turning it off while the startup refresh runs leaves it off', async () => {
  const { service, hookFiles, readJson, cleanup } = await setup({ scriptDelayMs: 50 });
  try {
    await service.update({ enabled: true });

    // The refresh has seen the hooks and waits on the script. The Settings request arrives in between.
    const refresh = service.refreshInstalledHooks();
    const disabled = await service.update({ enabled: false });
    await refresh;

    assert.equal(disabled.enabled, false);
    assert.equal((await service.getStatus()).enabled, false);
    assert.deepEqual(await readJson(hookFiles.claude.filePath), {});
    assert.deepEqual(await readJson(hookFiles.codex.filePath), {});
  } finally {
    await cleanup();
  }
});
