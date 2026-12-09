import os from 'node:os';
import path from 'node:path';

import {
  listCodexHooks,
  providerModelsService,
  resolveCodexCommandLine,
  trustCodexHook,
} from '@/modules/providers/index.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { AutoLearnProvider } from '@/shared/types.js';
import { resolveClaudeUserSettingsPath } from '@/shared/utils.js';

import { createAutoLearnProposalsService } from './auto-learn-proposals.service.js';
import { createAutoLearnRouter } from './auto-learn.routes.js';
import { createAutoLearnService, readHookScript } from './auto-learn.service.js';

const CODEX_HOOKS_TIMEOUT_MS = 10_000;

/**
 * How a hook starts a script under the runtime this server runs on. The
 * desktop app's runtime is Electron, which acts as Node only while
 * `ELECTRON_RUN_AS_NODE` is set. A POSIX shell sets it in front of the
 * command. On Windows the service writes a launcher file that sets it, and
 * needs the program's path for that.
 */
function resolveHookRuntime(): { nodeCommand: string } | { windowsDesktopRuntime: string } {
  if (!process.versions.electron) {
    return { nodeCommand: `"${process.execPath}"` };
  }
  return process.platform === 'win32'
    ? { windowsDesktopRuntime: process.execPath }
    : { nodeCommand: `ELECTRON_RUN_AS_NODE=1 "${process.execPath}"` };
}

/**
 * Each CLI's user-level hooks file, and the event that reports a session's
 * activity. Claude Code ends a process per chat turn and fires `SessionEnd`
 * each time. Codex fires `Stop` when a turn ends, and `SessionEnd` only once
 * a thread is closed or archived.
 */
function resolveHookFile(provider: AutoLearnProvider): { filePath: string; event: string } {
  return provider === 'claude'
    ? { filePath: resolveClaudeUserSettingsPath(), event: 'SessionEnd' }
    : { filePath: path.join(resolveUserConfigDirectory('codex'), 'hooks.json'), event: 'Stop' };
}

/** The directory a CLI keeps the user's own configuration, instructions and skills in. */
function resolveUserConfigDirectory(provider: AutoLearnProvider): string {
  return provider === 'claude'
    ? path.dirname(resolveClaudeUserSettingsPath())
    : process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
}

function resolveCliCommand(provider: AutoLearnProvider): string[] | null {
  if (provider === 'codex') {
    return resolveCodexCommandLine();
  }
  const claudePath = resolveClaudeCodeExecutablePath();
  return claudePath ? [claudePath] : null;
}

const dataDirectory = path.join(os.homedir(), '.cloudcli', 'auto-learn');

/** The instruction file a CLI loads for the user in every project. */
const resolveUserInstructionFile = (provider: AutoLearnProvider): string => (
  path.join(resolveUserConfigDirectory(provider), provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md')
);

const autoLearnService = createAutoLearnService({
  dataDirectory,
  userInstructionFile: resolveUserInstructionFile,
  hookFile: resolveHookFile,
  getModels: (provider) => providerModelsService.getProviderModels(provider),
  resolveCommand: resolveCliCommand,
  hookRuntime: resolveHookRuntime(),
  readHookScript,
  // Settings waits on this answer. A Codex that hangs is given up on, and the row falls back.
  listCodexHooks: (cwd) => listCodexHooks(cwd, AbortSignal.timeout(CODEX_HOOKS_TIMEOUT_MS)),
  trustCodexHook: (hook) => trustCodexHook(hook),
});

const autoLearnProposalsService = createAutoLearnProposalsService({
  dataDirectory,
  userInstructionFile: resolveUserInstructionFile,
  userSkillsDirectory: (provider) => path.join(resolveUserConfigDirectory(provider), 'skills'),
});

/** Auto learn router assembled for the authenticated server mount. */
export const autoLearnRoutes = createAutoLearnRouter(autoLearnService, autoLearnProposalsService);

/**
 * Brings an enabled Auto learn install in line with the running server. A
 * failure is logged and never stops the start.
 */
export async function refreshAutoLearnHooks(): Promise<void> {
  try {
    await autoLearnService.refreshInstalledHooks();
  } catch (error) {
    console.warn('[AutoLearn] Could not refresh the installed session hooks:', error);
  }
}
