import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';

/**
 * Tracks whether the Browser Use workspace is enabled in server settings, and whether
 * its visible co-browse engine is selected (the Browser tool is then labelled Co-browse).
 * `browserUseEnabled` is null until the settings have answered once, so that a caller
 * can tell "off" from "not known yet": the workspace keeps a saved Browser panel open
 * through a reload on the first, and closes it only on the second.
 */
export function useBrowserUseEnabled() {
  // Whether the server has Browser Use on; null while the first answer is on its way.
  const [browserUseEnabled, setBrowserUseEnabled] = useState<boolean | null>(null);
  // The Browser tool is labelled Co-browse only while that engine is selected.
  const [isCoBrowse, setIsCoBrowse] = useState(false);

  // Two requests can overlap, and only the answer to the last one counts.
  const settingsRequestIdRef = useRef(0);

  const loadBrowserUseSettings = useCallback(async () => {
    const requestId = (settingsRequestIdRef.current += 1);
    try {
      const response = await api.browserUse.settings();
      const data = await response.json();
      if (settingsRequestIdRef.current !== requestId) return;
      const settings = data?.data?.settings;
      const enabled = Boolean(response.ok && data?.success !== false && settings?.enabled);
      setBrowserUseEnabled(enabled);
      setIsCoBrowse(enabled && settings?.browserBackend === 'co-browse');
    } catch {
      if (settingsRequestIdRef.current !== requestId) return;
      setBrowserUseEnabled(false);
      setIsCoBrowse(false);
    }
  }, []);

  useEffect(() => {
    void loadBrowserUseSettings();
    window.addEventListener('browserUseSettingsChanged', loadBrowserUseSettings);
    return () => window.removeEventListener('browserUseSettingsChanged', loadBrowserUseSettings);
  }, [loadBrowserUseSettings]);

  return { browserUseEnabled, isCoBrowse };
}
