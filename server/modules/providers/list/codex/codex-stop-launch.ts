/**
 * Stopping a Codex run so that the commands it started stop too.
 *
 * The SDK spawns the Codex CLI in CloudCLI's own process group and stops it
 * with SIGTERM. Codex starts every shell command in a process group of its
 * own, so the CLI dies and its commands are reparented to init and keep
 * running (a `sleep`, a dev server, a long build). Killing "the group" of the
 * CLI is not an option either: that group is CloudCLI's.
 *
 * So the CLI is started through a small launcher (`codex-stop-launcher.ts`).
 * On SIGTERM, SIGINT or SIGHUP the launcher freezes the CLI, reads the process
 * table, signals every process group the CLI's descendants lead (never its
 * own, which is CloudCLI's), then the CLI, and after a grace period SIGKILLs
 * whatever is left. The SDK needs an executable path, and npm does not keep
 * the executable bit reliably, so a three-line `/bin/sh` shim that runs the
 * launcher through this server's Node is written to a private temp directory.
 *
 * Windows has neither process groups nor `ps`; the CLI is started as before.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Environment variable through which the shim's caller tells the launcher
 * which Codex executable to start. Read and removed by `codex-stop-launcher.ts`.
 */
export const CODEX_EXECUTABLE_ENV_KEY = 'CLOUDCLI_CODEX_EXECUTABLE';

const DEFAULT_GRACE_MS = 3000;
const DEFAULT_POLL_MS = 100;

type ProcessTableEntry = {
  pid: number;
  ppid: number;
  pgid: number;
  state: string;
  startedAt: string;
};

/**
 * Parses C-locale `ps -A -o pid=,ppid=,pgid=,stat=,lstart=` output.
 * Skip incomplete rows: they cannot reliably identify a process.
 *
 * Exported for the launch tests in `providers/tests`.
 */
export function parseProcessTable(output: string): ProcessTableEntry[] {
  const entries: ProcessTableEntry[] = [];
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/);
    if (match) {
      entries.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        state: match[4],
        startedAt: match[5].replace(/\s+/g, ' '),
      });
    }
  }
  return entries;
}

function readProcessTable(): ProcessTableEntry[] | null {
  try {
    const output = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseProcessTable(output);
  } catch {
    return null;
  }
}

/**
 * Every process below `rootPid` in `table`, at any depth, in breadth-first
 * order. The root itself is not included.
 *
 * Exported for the launch tests in `providers/tests`.
 */
export function collectDescendants(table: ProcessTableEntry[], rootPid: number): ProcessTableEntry[] {
  const childrenByParent = new Map<number, ProcessTableEntry[]>();
  for (const entry of table) {
    const siblings = childrenByParent.get(entry.ppid) ?? [];
    siblings.push(entry);
    childrenByParent.set(entry.ppid, siblings);
  }

  const descendants: ProcessTableEntry[] = [];
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift() as number;
    for (const child of childrenByParent.get(parent) ?? []) {
      if (!seen.has(child.pid)) {
        seen.add(child.pid);
        descendants.push(child);
        queue.push(child.pid);
      }
    }
  }
  return descendants;
}

type StopDependencies = {
  readTable: () => ProcessTableEntry[] | null;
  /** `target` is a pid, or a negated process group id. Returns false when the target is gone. */
  signal: (target: number, signal: NodeJS.Signals) => boolean;
  sleep: (ms: number) => Promise<void>;
  ownPid: number;
  graceMs: number;
  pollMs: number;
};

type StopSummary = {
  /** False when the process table could not be read and only the CLI was signalled. */
  usedProcessTable: boolean;
  groupsSignalled: number[];
  pidsSignalled: number[];
  /** Tracked pids identified as still alive after the grace period, which were then SIGKILLed. */
  killed: number[];
};

const defaultStopDependencies: StopDependencies = {
  readTable: readProcessTable,
  signal: (target, signal) => {
    try {
      process.kill(target, signal);
      return true;
    } catch {
      return false;
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ownPid: process.pid,
  graceMs: DEFAULT_GRACE_MS,
  pollMs: DEFAULT_POLL_MS,
};

/**
 * Stops the Codex CLI at `rootPid` and every process it started.
 *
 * Order matters:
 * 1. SIGSTOP the CLI so it cannot start anything between the snapshot and the kill.
 * 2. Read the process table once and collect the CLI's descendants.
 * 3. SIGTERM each process group a descendant belongs to. The caller's own group
 *    (CloudCLI's, which the CLI shares) is never signalled as a group; a
 *    descendant in it is signalled by pid instead.
 * 4. SIGTERM, then SIGCONT, the CLI.
 * 5. Wait up to `graceMs`, then SIGKILL every tracked process still alive. A
 *    process counts as the same one only while its pid and start time match.
 *    Start time survives an exec. The portable ps field has one-second
 *    precision, so this mitigates PID reuse rather than guaranteeing against it.
 *
 * Without a process table (no `ps`), only the CLI is signalled, which is the
 * behaviour before this launcher existed.
 *
 * Used by `codex-stop-launcher.ts`; exported with injectable dependencies for
 * the launch tests in `providers/tests`.
 */
export async function stopCodexProcessTree(
  rootPid: number,
  overrides: Partial<StopDependencies> = {},
): Promise<StopSummary> {
  const deps: StopDependencies = { ...defaultStopDependencies, ...overrides };
  deps.signal(rootPid, 'SIGSTOP');

  const table = deps.readTable();
  if (!table) {
    deps.signal(rootPid, 'SIGTERM');
    deps.signal(rootPid, 'SIGCONT');
    return { usedProcessTable: false, groupsSignalled: [], pidsSignalled: [rootPid], killed: [] };
  }

  const ownGroup = table.find((entry) => entry.pid === deps.ownPid)?.pgid ?? null;
  const root = table.find((entry) => entry.pid === rootPid);
  const descendants = collectDescendants(table, rootPid);
  // A group id of 0 or 1, or the caller's own group, must never be signalled as a group.
  const isSafeGroup = (pgid: number) => pgid > 1 && pgid !== ownGroup;

  const groups = [...new Set(descendants.map((entry) => entry.pgid).filter(isSafeGroup))];
  const loosePids = descendants.filter((entry) => !isSafeGroup(entry.pgid)).map((entry) => entry.pid);

  for (const group of groups) {
    deps.signal(-group, 'SIGTERM');
  }
  for (const pid of loosePids) {
    deps.signal(pid, 'SIGTERM');
  }
  deps.signal(rootPid, 'SIGTERM');
  deps.signal(rootPid, 'SIGCONT');

  const tracked = [...(root ? [root] : []), ...descendants];
  const survivors = (): ProcessTableEntry[] => {
    const now = new Map((deps.readTable() ?? []).map((entry) => [entry.pid, entry]));
    return tracked.flatMap((entry) => {
      const current = now.get(entry.pid);
      return current && !current.state.startsWith('Z') && current.startedAt === entry.startedAt
        ? [{ entry, current }]
        : [];
    });
  };

  let remaining = survivors();
  const deadline = Date.now() + deps.graceMs;
  while (remaining.length > 0 && Date.now() < deadline) {
    await deps.sleep(deps.pollMs);
    remaining = survivors();
  }

  // Escalate only groups still occupied by an identified survivor from that
  // group. A survivor that moved groups is signalled by PID only.
  const survivorGroups = new Set(remaining
    .filter(({ entry, current }) => current.pgid === entry.pgid && groups.includes(entry.pgid))
    .map(({ entry }) => entry.pgid));
  for (const group of survivorGroups) {
    deps.signal(-group, 'SIGKILL');
  }
  for (const { entry } of remaining) {
    deps.signal(entry.pid, 'SIGKILL');
  }

  return {
    usedProcessTable: true,
    groupsSignalled: groups,
    pidsSignalled: [...loosePids, rootPid],
    killed: remaining.map(({ entry }) => entry.pid),
  };
}

// ---------------------------

/**
 * Node flags the launcher needs to load the same way this server does: under
 * tsx in development (`--require` / `--import` loaders), none in the build.
 * Anything else (`--inspect`, `--watch`, test-runner flags) is left out.
 */
function readLoaderArgs(execArgv: string[]): string[] {
  const valueFlags = new Set(['--require', '-r', '--import', '--loader', '--experimental-loader']);
  const loaderArgs: string[] = [];
  for (let index = 0; index < execArgv.length; index += 1) {
    const arg = execArgv[index];
    const flag = arg.split('=')[0];
    if (!valueFlags.has(flag)) {
      continue;
    }
    if (arg.includes('=')) {
      loaderArgs.push(arg);
    } else if (index + 1 < execArgv.length) {
      loaderArgs.push(arg, execArgv[index + 1]);
      index += 1;
    }
  }
  return loaderArgs;
}

function quoteForShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

let shimDirectory: string | null = null;

function writeShim(content: string): string {
  const name = `codex-stop-launcher-${createHash('sha256').update(content).digest('hex').slice(0, 12)}.sh`;
  if (shimDirectory && fs.existsSync(path.join(shimDirectory, name))) {
    return path.join(shimDirectory, name);
  }
  // A fresh private directory per server process: nothing persists in the
  // home directory, and on a shared /tmp nobody else can plant the shim.
  // Recreated if a temp cleaner removed it while the server ran.
  if (!shimDirectory || !fs.existsSync(shimDirectory)) {
    shimDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-codex-'));
  }
  const shimPath = path.join(shimDirectory, name);
  const temporaryPath = `${shimPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, content, { mode: 0o700 });
  fs.renameSync(temporaryPath, shimPath);
  return shimPath;
}

/**
 * The Codex SDK options that start `executablePath` through the stop launcher:
 * `codexPathOverride` is the shim, and `env` names the real executable for the
 * launcher. Returns null on Windows, or when the shim cannot be written, so the
 * caller starts the CLI directly as before.
 *
 * Used by `codex-runtime.provider.ts` for every chat run.
 */
export function createStoppableCodexOptions(input: {
  executablePath: string;
  env: Record<string, string>;
}): { codexPathOverride: string; env: Record<string, string> } | null {
  if (process.platform === 'win32') {
    return null;
  }

  try {
    const moduleFile = fileURLToPath(import.meta.url);
    // `.ts` under tsx in development, `.js` in the build.
    const launcherFile = path.join(path.dirname(moduleFile), `codex-stop-launcher${path.extname(moduleFile)}`);
    const command = [process.execPath, ...readLoaderArgs(process.execArgv), launcherFile].map(quoteForShell).join(' ');
    const content = [
      '#!/bin/sh',
      '# Written by CloudCLI (codex-stop-launch.ts): starts the Codex CLI through its stop launcher.',
      `exec ${command} "$@"`,
      '',
    ].join('\n');

    return {
      codexPathOverride: writeShim(content),
      env: { ...input.env, [CODEX_EXECUTABLE_ENV_KEY]: input.executablePath },
    };
  } catch (error) {
    console.warn('[Codex] Could not prepare the stop launcher; a stopped run may leave its commands running:', error);
    return null;
  }
}
