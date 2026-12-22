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

test('parseProcessTable reads process identity and state, skipping incomplete rows', () => {
  const table = parseProcessTable([
    '    1     0     1 Ss Mon Dec  7 12:00:01 2026',
    '  500     1   500 Z+ Mon Dec  7 12:00:02 2026',
    '  501   500   500 R -',
    'garbage line',
    '',
  ].join('\n'));
  assert.deepEqual(table, [
    { pid: 1, ppid: 0, pgid: 1, state: 'Ss', startedAt: 'Mon Dec 7 12:00:01 2026' },
    { pid: 500, ppid: 1, pgid: 500, state: 'Z+', startedAt: 'Mon Dec 7 12:00:02 2026' },
  ]);
});

type TestEntry = ReturnType<typeof parseProcessTable>[number];

function entry(pid: number, ppid: number, pgid: number, state = 'S', second = '00'): TestEntry {
  return { pid, ppid, pgid, state, startedAt: `Mon Dec 7 12:00:${second} 2026` };
}

test('collectDescendants walks every level below the root and nothing else', () => {
  const table = [
    entry(500, 1, 500), entry(501, 500, 500), entry(502, 501, 502),
    entry(503, 502, 502), entry(504, 501, 504), entry(600, 1, 600), entry(601, 600, 600),
  ];
  assert.deepEqual(collectDescendants(table, 501).map((process) => process.pid), [502, 504, 503]);
});

// ---------------- stop order, with a fake process table ----------------

/** The CLI shares the server's group, and most commands lead their own. */
function fakeCodexTree(): TestEntry[] {
  return [
    entry(500, 1, 500),   // server
    entry(510, 500, 500), // launcher
    entry(511, 510, 500), // CLI
    entry(520, 511, 520), entry(521, 520, 520), entry(530, 511, 530),
    entry(540, 511, 500), // helper in the server's group
  ];
}

test('stopCodexProcessTree freezes the CLI first and never signals the caller\'s group', async () => {
  const signals: Array<[number, string]> = [];
  let alive = fakeCodexTree();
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

test('survivor matching uses start time, not command text or parent PID', async () => {
  const signals: Array<[number, string]> = [];
  const snapshot = fakeCodexTree().map((process) => ({ ...process, command: 'original' }));
  const afterTerm = [
    entry(500, 1, 500),
    entry(510, 500, 500),
    { ...entry(520, 1, 520), command: 'different' },       // same process image identity
    { ...entry(521, 1, 520, 'Z'), command: 'original' },   // exited, awaiting reap
    { ...entry(530, 1, 530, 'S', '01'), command: 'original' }, // recycled PID
  ];
  let reads = 0;
  const summary = await stopCodexProcessTree(511, {
    ownPid: 510,
    readTable: () => (reads++ === 0 ? snapshot : afterTerm),
    signal: (target, signal) => {
      signals.push([target, signal]);
      return true;
    },
    graceMs: 0,
  });

  assert.deepEqual(summary.killed, [520]);
  assert.deepEqual(signals.filter(([, signal]) => signal === 'SIGKILL'), [
    [-520, 'SIGKILL'], [520, 'SIGKILL'],
  ]);
});

test('a surviving process that moved groups is escalated only by PID', async () => {
  const signals: Array<[number, string]> = [];
  let reads = 0;
  const summary = await stopCodexProcessTree(511, {
    ownPid: 510,
    readTable: () => (reads++ === 0 ? fakeCodexTree() : [entry(520, 1, 500)]),
    signal: (target, signal) => {
      signals.push([target, signal]);
      return true;
    },
    graceMs: 0,
  });
  assert.deepEqual(summary.killed, [520]);
  assert.deepEqual(signals.filter(([, signal]) => signal === 'SIGKILL'), [[520, 'SIGKILL']]);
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

function processTable(): TestEntry[] {
  return parseProcessTable(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  }));
}

function isSameLiveProcess(original: TestEntry): boolean {
  return processTable().some((current) => current.pid === original.pid
    && current.startedAt === original.startedAt && !current.state.startsWith('Z'));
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

test('stopping the launcher ends a command the CLI started in its own process group', { skip: isWindows }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stop-test-'));
  const readyFile = path.join(directory, 'ready.json');
  const fixture = path.join(directory, 'fake-codex.cjs');
  const executable = path.join(directory, 'fake-codex');
  fs.writeFileSync(executable, '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_SCRIPT"\n', { mode: 0o755 });
  fs.writeFileSync(fixture, `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      detached: true, stdio: 'ignore',
    });
    child.once('error', () => process.exit(1));
    child.once('spawn', () => {
      const file = process.env.FIXTURE_READY;
      fs.writeFileSync(file + '.tmp', JSON.stringify({ cli: process.pid, command: child.pid }));
      fs.renameSync(file + '.tmp', file);
    });
  `);
  const options = createStoppableCodexOptions({
    executablePath: executable,
    env: {
      ...process.env as Record<string, string>,
      FIXTURE_NODE: process.execPath,
      FIXTURE_SCRIPT: fixture,
      FIXTURE_READY: readyFile,
    },
  });
  assert.ok(options);

  function readReady(): { cli: number; command: number } | undefined {
    return fs.existsSync(readyFile) ? JSON.parse(fs.readFileSync(readyFile, 'utf8')) : undefined;
  }

  const launcher = spawn(options.codexPathOverride, ['exec'], { env: options.env, stdio: 'ignore' });
  let result: { code: number | null; signal: NodeJS.Signals | null } | Error | undefined;
  launcher.once('error', (error) => { result = error; });
  launcher.once('close', (code, signal) => { result = { code, signal }; });
  let owned: TestEntry[] = [];
  t.after(async () => {
    try {
      if (!result) {
        launcher.kill('SIGTERM');
        if (!await waitFor(() => Boolean(result), 4_000)) {
          launcher.kill('SIGKILL');
          assert.ok(await waitFor(() => Boolean(result), 1_000), 'could not reap the launcher');
        }
      }
    } finally {
      try {
        for (const processEntry of owned) {
          if (isSameLiveProcess(processEntry)) {
            try {
              process.kill(processEntry.pid, 'SIGKILL');
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            }
          }
        }
        assert.ok(await waitFor(() => owned.every((row) => !isSameLiveProcess(row)), 1_000),
          'could not clean up the fixture');
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  assert.ok(await waitFor(() => Boolean(readReady() || result), 5_000), 'fixture did not start');
  const ready = readReady();
  assert.ok(ready, 'launcher exited before the fixture was ready');
  const table = processTable();
  const cli = table.find((row) => row.pid === ready.cli && row.ppid === launcher.pid);
  const command = table.find((row) => row.pid === ready.command && row.ppid === ready.cli);
  owned = [command, cli].filter((row): row is TestEntry => row !== undefined);

  const launcherGroup = table.find((row) => row.pid === launcher.pid)?.pgid;
  assert.ok(cli && command && launcherGroup && command.pgid === command.pid && command.pgid !== launcherGroup);
  launcher.kill('SIGTERM'); // what the SDK does on abort
  assert.ok(await waitFor(() => !isSameLiveProcess(command), 5_000), 'the command was left running');
  assert.ok(await waitFor(() => Boolean(result), 5_000), 'the launcher did not exit');
  assert.deepEqual(result, { code: 143, signal: null });
});
