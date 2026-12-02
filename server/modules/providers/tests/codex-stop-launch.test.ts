import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  collectDescendants,
  createStoppableCodexOptions,
  parseProcessTable,
  stopCodexProcessTree,
} from '@/modules/providers/list/codex/codex-stop-launch.js';

const isWindows = process.platform === 'win32';

// ---------------- process table ----------------

test('parseProcessTable reads pid, ppid, pgid and the command line', () => {
  const table = parseProcessTable([
    '    1     0     1 /sbin/launchd',
    '  500     1   500 node server.js --port 3001',
    '  501   500   500 /usr/bin/codex exec --experimental-json',
    'garbage line',
    '',
  ].join('\n'));
  assert.deepEqual(table, [
    { pid: 1, ppid: 0, pgid: 1, command: '/sbin/launchd' },
    { pid: 500, ppid: 1, pgid: 500, command: 'node server.js --port 3001' },
    { pid: 501, ppid: 500, pgid: 500, command: '/usr/bin/codex exec --experimental-json' },
  ]);
});

test('collectDescendants walks every level below the root and nothing else', () => {
  const table = parseProcessTable([
    '500 1 500 server',
    '501 500 500 codex',
    '502 501 502 zsh -lc build',
    '503 502 502 make',
    '504 501 504 python3 sleep',
    '600 1 600 unrelated',
    '601 600 600 unrelated child',
  ].join('\n'));
  assert.deepEqual(collectDescendants(table, 501).map((entry) => entry.pid), [502, 504, 503]);
});

// ---------------- stop order, with a fake process table ----------------

/** Mirrors what was measured on macOS: the CLI shares the server's group, each command leads its own. */
function fakeCodexTree(): string {
  return [
    '500 1 500 node server',              // the CloudCLI server (owns group 500)
    '510 500 500 node launcher',          // the launcher (same group as the server)
    '511 510 500 codex exec',             // the Codex CLI (same group as the server)
    '520 511 520 zsh -lc sleep 60',       // a command in its own group
    '521 520 520 sleep 60',
    '530 511 530 node_repl',              // a helper in its own group
    '540 511 500 helper-in-server-group', // a child that stayed in the server's group
  ].join('\n');
}

test('stopCodexProcessTree freezes the CLI first and never signals the caller\'s group', async () => {
  const signals: Array<[number, string]> = [];
  let alive = parseProcessTable(fakeCodexTree());
  const summary = await stopCodexProcessTree(511, {
    ownPid: 510,
    readTable: () => alive,
    signal: (target, signal) => {
      signals.push([target, signal]);
      if (signal === 'SIGTERM' && target < 0) {
        alive = alive.filter((entry) => entry.pgid !== -target);
      } else if (signal === 'SIGTERM') {
        alive = alive.filter((entry) => entry.pid !== target);
      }
      return true;
    },
    sleep: async () => {},
    graceMs: 50,
    pollMs: 1,
  });

  assert.deepEqual(signals[0], [511, 'SIGSTOP']);
  assert.ok(!signals.some(([target]) => target === -500), 'the server group must never be signalled');
  assert.ok(!signals.some(([target]) => target === 500 || target === 510), 'neither the server nor the launcher is signalled');
  assert.deepEqual(summary.groupsSignalled.sort(), [520, 530]);
  assert.deepEqual(summary.pidsSignalled, [540, 511]);
  assert.deepEqual(summary.killed, []);
  // The CLI is terminated and continued only after its commands were signalled.
  const cliTerm = signals.findIndex(([target, signal]) => target === 511 && signal === 'SIGTERM');
  assert.ok(cliTerm > signals.findIndex(([target]) => target === -520));
  assert.deepEqual(signals[cliTerm + 1], [511, 'SIGCONT']);
});

test('stopCodexProcessTree SIGKILLs survivors after the grace period, but not recycled pids', async () => {
  const signals: Array<[number, string]> = [];
  const snapshot = parseProcessTable(fakeCodexTree());
  // 520 ignores SIGTERM; 530's pid was reused by an unrelated program.
  const afterTerm = parseProcessTable('500 1 500 node server\n510 500 500 node launcher\n520 511 520 zsh -lc sleep 60\n530 1 530 something else');
  let reads = 0;
  const summary = await stopCodexProcessTree(511, {
    ownPid: 510,
    readTable: () => (reads++ === 0 ? snapshot : afterTerm),
    signal: (target, signal) => {
      signals.push([target, signal]);
      return true;
    },
    sleep: async () => {},
    graceMs: 20,
    pollMs: 1,
  });

  assert.deepEqual(summary.killed, [520]);
  assert.ok(signals.some(([target, signal]) => target === -520 && signal === 'SIGKILL'));
  assert.ok(!signals.some(([target, signal]) => (target === 530 || target === -530) && signal === 'SIGKILL'));
});

test('stopCodexProcessTree falls back to signalling only the CLI without a process table', async () => {
  const signals: Array<[number, string]> = [];
  const summary = await stopCodexProcessTree(511, {
    readTable: () => null,
    signal: (target, signal) => {
      signals.push([target, signal]);
      return true;
    },
  });
  assert.equal(summary.usedProcessTable, false);
  assert.deepEqual(signals, [[511, 'SIGSTOP'], [511, 'SIGTERM'], [511, 'SIGCONT']]);
});

// ---------------- the real launcher, against a fake Codex CLI ----------------

function makeFakeCli(script: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stop-test-'));
  const file = path.join(directory, 'fake-codex');
  fs.writeFileSync(file, script, { mode: 0o755 });
  return file;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

test('createStoppableCodexOptions points the SDK at a private shim and names the real CLI', { skip: isWindows }, () => {
  const options = createStoppableCodexOptions({ executablePath: '/opt/codex', env: { PATH: '/usr/bin' } });
  assert.ok(options);
  assert.equal(options.env.CLOUDCLI_CODEX_EXECUTABLE, '/opt/codex');
  assert.equal(options.env.PATH, '/usr/bin');
  const stat = fs.statSync(options.codexPathOverride);
  assert.equal(stat.mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.dirname(options.codexPathOverride)).mode & 0o077, 0, 'the shim directory is private');
  assert.match(fs.readFileSync(options.codexPathOverride, 'utf8'), /^#!\/bin\/sh\n/);
});

test('the launcher passes arguments, stdin, stdout and the exit code through', { skip: isWindows }, async () => {
  const fake = makeFakeCli('#!/bin/sh\necho "args:$*"\ncat\nexit 3\n');
  const options = createStoppableCodexOptions({ executablePath: fake, env: { ...process.env } as Record<string, string> });
  assert.ok(options);

  const child = spawn(options.codexPathOverride, ['exec', '--experimental-json'], { env: options.env });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stdin.end('hello from the sdk\n');
  const code = await new Promise((resolve) => child.on('exit', resolve));

  assert.equal(stdout, 'args:exec --experimental-json\nhello from the sdk\n');
  assert.equal(code, 3);
});

test('stopping the launcher ends a command the CLI started in its own process group', { skip: isWindows }, async () => {
  // `set -m` gives the background job its own process group, as Codex does for every command.
  const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stop-pid-')), 'pid');
  const fake = makeFakeCli(`#!/bin/sh\nset -m\nsleep 300 &\necho $! > '${pidFile}'\nwait\n`);
  const options = createStoppableCodexOptions({ executablePath: fake, env: { ...process.env } as Record<string, string> });
  assert.ok(options);

  const launcher = spawn(options.codexPathOverride, ['exec'], { env: options.env, stdio: 'ignore' });
  assert.ok(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 10_000));
  const commandPid = Number(fs.readFileSync(pidFile, 'utf8').trim());

  // Precondition: the command really is outside the launcher's group, like a Codex command.
  const groups = parseProcessTable(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' }));
  const commandGroup = groups.find((entry) => entry.pid === commandPid)?.pgid;
  const launcherGroup = groups.find((entry) => entry.pid === launcher.pid)?.pgid;
  assert.ok(commandGroup && launcherGroup && commandGroup !== launcherGroup);

  const exited = new Promise((resolve) => launcher.on('exit', (code, signal) => resolve({ code, signal })));
  launcher.kill('SIGTERM'); // what the SDK does on abort
  assert.ok(await waitFor(() => !isAlive(commandPid), 5_000), 'the command was left running');
  assert.deepEqual(await exited, { code: 143, signal: null });
});
