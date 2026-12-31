import { createContext, useContext } from 'react';

import type { InstallMode, ReleaseInfo } from '@/shared/types';

type VersionCheckState = {
  updateAvailable: boolean;
  latestVersion: string | null;
  currentVersion: string;
  releaseInfo: ReleaseInfo | null;
  installMode: InstallMode;
  runningVersion: string | null;
  restartRequired: boolean;
};

export const VersionCheckContext = createContext<VersionCheckState | null>(null);

export function useVersionCheck(): VersionCheckState {
  const state = useContext(VersionCheckContext);
  if (!state) {
    throw new Error('useVersionCheck must be used within a VersionCheckProvider');
  }
  return state;
}

/**
 * Compares the numeric `major.minor.patch` cores of two version strings.
 * A pre-release or build suffix (`1.37.11-coagent.12`, `1.38.0+sha`) is
 * ignored: a fork build or a local pre-release of the same core is not older
 * than that release. Parsing the suffix into a part used to turn `11-coagent`
 * into NaN, read as 0, so every suffixed build looked out of date.
 * @returns positive if v1 > v2, negative if v1 < v2, 0 if equal
 */
export const compareVersions = (v1: string, v2: string) => {
  const core = (version: string) => version
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/, 1)[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  const parts1 = core(v1);
  const parts2 = core(v2);

  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const p1 = parts1[i] || 0;
    const p2 = parts2[i] || 0;
    if (p1 !== p2) return p1 - p2;
  }
  return 0;
};
