import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { api } from '@/shared/api';
import { APP_VERSION } from '@/shared/constants';
import { compareVersions, VersionCheckContext } from '@/shared/context/VersionCheckContext';
import type { InstallMode, ReleaseInfo } from '@/shared/types';

const POLL_INTERVAL_MS = 5 * 60 * 1000;
const RELEASE_PAGE_URL = 'https://github.com/siteboon/claudecodeui/releases/latest';

type LatestRelease = {
  version: string;
  info: ReleaseInfo;
};

/** Mounted by App to share one version check between the sidebar and About tab. */
export function VersionCheckProvider({ children }: { children: ReactNode }) {
  // Keep the release version and its details together for both consumers.
  const [release, setRelease] = useState<LatestRelease | null>(null);
  // The server's install mode controls which update actions the sidebar offers.
  const [installMode, setInstallMode] = useState<InstallMode>('git');
  // Compare the running server with the installed bundle to detect a pending restart.
  const [runningVersion, setRunningVersion] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // A successful health check is sufficient for the session; retry failed
    // or incomplete checks without overlapping a request already in flight.
    let healthComplete = false;
    let healthPending = false;

    const fetchHealth = async () => {
      if (healthComplete || healthPending || signal.aborted) return;
      healthPending = true;
      try {
        const response = await api.version.health(signal);
        if (!response.ok) return;
        const data = await response.json();
        if (signal.aborted) return;
        const hasInstallMode = data.installMode === 'npm' || data.installMode === 'git';
        if (hasInstallMode) {
          setInstallMode(data.installMode);
        }
        // `data.version` is the version the server process is actually running.
        // This module's `version` is baked into the frontend bundle at build
        // time, so it reflects the installed (on-disk) package. If they differ,
        // the package was updated but the server process was not restarted, and
        // DB-backed actions may silently fail until it is.
        const hasRunningVersion = typeof data.version === 'string' && data.version.length > 0;
        if (hasRunningVersion) {
          setRunningVersion(data.version);
        }
        healthComplete = hasInstallMode && hasRunningVersion;
      } catch {
        // Retry on the next scheduled poll.
      } finally {
        healthPending = false;
      }
    };
    const checkVersion = async () => {
      try {
        const response = await api.version.latestRelease(signal);
        if (!response.ok) return;
        const data = await response.json();
        if (signal.aborted) return;

        setRelease(data.tag_name ? {
          version: data.tag_name.replace(/^v/, ''),
          info: {
            title: data.name || data.tag_name,
            body: data.body || '',
            htmlUrl: data.html_url || RELEASE_PAGE_URL,
            publishedAt: data.published_at,
          },
        } : null);
      } catch (error) {
        if (signal.aborted) return;
        console.error('Version check failed:', error);
      }
    };

    const poll = () => {
      if (signal.aborted) return;
      void fetchHealth();
      void checkVersion();
    };
    // Let StrictMode clean up its first effect before starting any requests.
    queueMicrotask(poll);
    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, []);

  const value = {
    updateAvailable: release !== null && compareVersions(release.version, APP_VERSION) > 0,
    latestVersion: release?.version ?? null,
    currentVersion: APP_VERSION,
    releaseInfo: release?.info ?? null,
    installMode,
    runningVersion,
    restartRequired: runningVersion !== null && runningVersion !== APP_VERSION,
  };

  return <VersionCheckContext.Provider value={value}>{children}</VersionCheckContext.Provider>;
}
