import { accessSync, constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isNewerVersion, probeCliVersion } from '@/shared/utils.js';

export type CliBinarySpec = {
  /** Executable name looked up on PATH, e.g. `agy`. */
  name: string;
  /** Env vars that override the lookup with an explicit path, checked in order. */
  envVars: string[];
  /**
   * Directories (relative to home) tried after PATH. Official installers often
   * use `~/.local/bin`, which a systemd service's PATH does not include.
   */
  fallbackDirs?: string[][];
};

export type BinaryResolutionDependencies = {
  env?: NodeJS.ProcessEnv;
  homeDirectory?: string;
  isExecutable?: (filePath: string) => boolean;
};

const defaultIsExecutable = (filePath: string) => {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** Resolves an ACP agent binary: env override → PATH → fallback dirs → bare name. */
export function resolveCliBinary(spec: CliBinarySpec, dependencies: BinaryResolutionDependencies = {}): string {
  const env = dependencies.env ?? process.env;
  for (const name of spec.envVars) {
    const configured = env[name]?.trim();
    if (configured) return configured;
  }

  const isExecutable = dependencies.isExecutable ?? defaultIsExecutable;
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];
  for (const directory of (env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${spec.name}${extension.toLowerCase()}`);
      // A relative PATH entry (e.g. `bin`) would break once the agent is spawned from another cwd.
      if (isExecutable(candidate)) return path.resolve(candidate);
    }
  }

  const home = dependencies.homeDirectory ?? os.homedir();
  for (const segments of spec.fallbackDirs ?? []) {
    const candidate = path.join(home, ...segments, spec.name);
    if (isExecutable(candidate)) return candidate;
  }
  return spec.name;
}

/**
 * How the CLI is named in errors: one label for both, or separate ones when the
 * "missing" error should name the executable but the version error should not.
 */
export type CliVersionLabel = string | { missing: string; version: string };

/** Throws when the binary is missing or older than `minimumVersion`. */
export function assertCliVersion(binary: string, label: CliVersionLabel, minimumVersion?: string): void {
  const labels = typeof label === 'string' ? { missing: label, version: label } : label;
  const probe = probeCliVersion(binary);
  if (!probe.installed || probe.exitCode !== 0 || !probe.version) {
    throw new Error(`${labels.missing} is not installed or did not report a version`);
  }
  if (minimumVersion && isNewerVersion(minimumVersion, probe.version)) {
    throw new Error(`${labels.version} ${minimumVersion} or newer is required (found ${probe.version})`);
  }
}
