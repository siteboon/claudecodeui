/**
 * Process entry point, never imported: the shim written by
 * `createStoppableCodexOptions` runs this file with the server's Node.
 *
 * It starts the Codex CLI named by `CLOUDCLI_CODEX_EXECUTABLE` with the same
 * arguments and the same stdio (the SDK's pipes pass straight through), and
 * mirrors its exit. When the SDK stops the run (SIGTERM) it stops the CLI and
 * every process the CLI started; see `stopCodexProcessTree`.
 *
 * Keep this file free of imports beyond Node built-ins and
 * `codex-stop-launch.ts`: it starts once per Codex turn.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';

import { CODEX_EXECUTABLE_ENV_KEY, stopCodexProcessTree } from './codex-stop-launch.js';

const STOP_SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

function exitCodeForSignal(signal: NodeJS.Signals): number {
  return 128 + (os.constants.signals[signal] ?? 1);
}

const executable = process.env[CODEX_EXECUTABLE_ENV_KEY];
if (!executable) {
  process.stderr.write(`codex-stop-launcher: ${CODEX_EXECUTABLE_ENV_KEY} is not set\n`);
  process.exit(127);
}

const childEnv = { ...process.env };
delete childEnv[CODEX_EXECUTABLE_ENV_KEY];

const child = spawn(executable, process.argv.slice(2), { stdio: 'inherit', env: childEnv });
let stopping = false;

child.on('error', (error) => {
  process.stderr.write(`codex-stop-launcher: could not start ${executable}: ${error.message}\n`);
  process.exit(127);
});

child.on('exit', (code, signal) => {
  if (stopping) {
    // The stop sequence below exits once everything it signalled is gone.
    return;
  }
  process.exit(signal ? exitCodeForSignal(signal) : code ?? 1);
});

for (const stopSignal of STOP_SIGNALS) {
  process.on(stopSignal, () => {
    if (stopping || child.pid === undefined) {
      return;
    }
    stopping = true;
    void stopCodexProcessTree(child.pid)
      .catch((error: unknown) => {
        process.stderr.write(`codex-stop-launcher: stop failed: ${error instanceof Error ? error.message : String(error)}\n`);
        child.kill('SIGKILL');
      })
      .finally(() => process.exit(exitCodeForSignal(stopSignal)));
  });
}
