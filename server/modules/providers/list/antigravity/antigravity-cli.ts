import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';

import { stripWrappingQuotes } from '@/shared/index.js';

/** How a short `agy` command ended. A failure to start or a timeout is returned, never thrown. */
type AntigravityCommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error: NodeJS.ErrnoException | null;
};

/**
 * Used by every Antigravity adapter that starts the CLI, by the CLI update
 * service and, through the providers barrel, by the websocket module's Shell
 * tab, so they all run the same install.
 *
 * `AGY_CLI_PATH` wins. Without it the official installer's location is tried
 * first: a server started by a service manager does not have `~/.local/bin` on
 * its PATH. Read on every call, because an install or update may finish while
 * the server runs.
 */
export function resolveAntigravityExecutable(): string {
  const configuredPath = stripWrappingQuotes(process.env.AGY_CLI_PATH ?? '');
  if (configuredPath) {
    return configuredPath;
  }
  const installerPath = path.join(os.homedir(), '.local', 'bin', 'agy');
  return fs.existsSync(installerPath) ? installerPath : 'agy';
}

/**
 * Used by the Antigravity auth, model and skill adapters for commands that
 * print an answer and exit. Asynchronous, unlike the shared version probe:
 * `agy models` asks Google and may take seconds. On a timeout the command is
 * killed and its pipes are closed, so a child it left behind cannot hold the
 * answer back.
 */
export function runAntigravityCommand(
  args: string[],
  options: { timeoutMs: number; cwd?: string },
): Promise<AntigravityCommandResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(resolveAntigravityExecutable(), args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const finish = (exitCode: number | null, error: NodeJS.ErrnoException | null) => {
      clearTimeout(deadline);
      resolve({ exitCode, stdout, stderr, error });
    };
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(null, Object.assign(new Error(`agy ${args.join(' ')} timed out`), { code: 'ETIMEDOUT' }));
    }, options.timeoutMs);

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (error) => finish(null, error));
    child.once('close', (exitCode) => finish(exitCode, null));
  });
}
