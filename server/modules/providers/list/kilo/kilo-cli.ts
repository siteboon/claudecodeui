import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Which Kilo CLI CloudCLI runs.
 *
 * Kilo's curl installer puts the binary at `~/.kilo/bin/kilo`, which is not on
 * a typical server process's PATH: a CloudCLI started from a desktop launcher
 * or a service manager would not find `kilo` even though the user runs it from
 * a terminal every day. So resolution falls back to that installer location,
 * and callers that spawn the bare name must put the resolved install's
 * directory on PATH themselves (the SDK spawns `kilo`, not the resolved path,
 * so the runtime prepends `binDir` around the spawn).
 *
 * Nothing is cached: `kilo upgrade` replaces the binary in place, and the next
 * turn must start the new one without a server restart.
 */

/**
 * One Kilo installation and where its directory sits, for bare-name spawns.
 * Produced by [[resolveKiloCli]] for the Kilo runtime (PATH around the SDK's
 * spawn) and Kilo auth (the version probe).
 */
export type KiloCli = {
  /** Only filesystem installs are resolved; the discriminator keeps room for a bundled one. */
  kind: 'path';
  /** Program that starts the CLI the way a terminal does. */
  command: string;
  /**
   * The directory holding `command`, which the runtime puts first on PATH
   * around the SDK's bare-name `kilo` spawn; null when the command is a bare
   * name that PATH must already resolve.
   */
  binDir: string | null;
};

/** Binary names of one Kilo install, per platform (an npm shim is a `.cmd` on Windows). */
const KILO_NAMES = process.platform === 'win32' ? ['kilo.exe', 'kilo.cmd'] : ['kilo'];

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return false;
    }
  } catch {
    return false;
  }
  if (process.platform === 'win32') {
    return true;
  }
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(directoryPath: string): boolean {
  try {
    return fs.statSync(directoryPath).isDirectory();
  } catch {
    return false;
  }
}

/** Strips the wrapping quotes a config file or shell command may have kept around a path. */
function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * The first `kilo` on PATH, as a shell would pick it. Windows keeps its PATH
 * under any casing, so the entry is looked up case-insensitively; entries that
 * are missing or not directories hold nothing and are skipped.
 */
function findKiloOnPath(env: NodeJS.ProcessEnv): string | null {
  const pathValue = process.platform === 'win32'
    ? Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1]
    : env.PATH;

  for (const directory of (pathValue ?? '').split(path.delimiter)) {
    if (!directory || !isDirectory(directory)) {
      continue;
    }
    for (const name of KILO_NAMES) {
      const candidate = path.join(directory, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/** The directory a resolved command should put first on PATH, when it has one. */
function binDirOf(command: string): string | null {
  const directory = path.dirname(command);
  return directory === command || !isDirectory(directory) ? null : directory;
}

/**
 * Resolves the Kilo CLI the way the user runs it: the `KILO_CLI_PATH` override
 * first, then the first `kilo` on PATH, then the installer's default
 * `~/.kilo/bin/kilo`. null when none of them holds an executable, so callers
 * can tell "not installed" from "found".
 *
 * Used by the Kilo runtime, which puts `binDir` first on PATH around the SDK's
 * `kilo serve` spawn, and by Kilo auth, which probes the resolved install's
 * version because `kilo` may not be on the server's own PATH.
 */
export function resolveKiloCli(env: NodeJS.ProcessEnv = process.env): KiloCli | null {
  const configured = stripWrappingQuotes(env.KILO_CLI_PATH ?? '');
  if (configured) {
    return { kind: 'path', command: configured, binDir: binDirOf(configured) };
  }

  const onPath = findKiloOnPath(env);
  if (onPath) {
    return { kind: 'path', command: onPath, binDir: path.dirname(onPath) };
  }

  const installerDir = path.join(os.homedir(), '.kilo', 'bin');
  for (const name of KILO_NAMES) {
    const candidate = path.join(installerDir, name);
    if (isExecutableFile(candidate)) {
      return { kind: 'path', command: candidate, binDir: installerDir };
    }
  }

  return null;
}

/**
 * Program and arguments that start the resolved install, flattened so callers
 * can shell-quote the whole line: exec the same Kilo a user runs instead of
 * whatever a fresh shell's PATH finds. null when no install is resolved.
 *
 * Used by the websocket module's Shell tab to run Kilo logins and sessions
 * through the resolved install.
 */
export function resolveKiloCommandLine(): string[] | null {
  const cli = resolveKiloCli();
  return cli ? [cli.command] : null;
}
