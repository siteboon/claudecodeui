import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';

/**
 * Tracks whether the Browser Use workspace is enabled in server settings, and whether
 * its visible co-browse engine is selected (the Browser tab is then labelled Co-browse).
 */
export function useBrowserUseEnabled() {
  const [browserUseEnabled, setBrowserUseEnabled] = useState(false);
  // The Browser tab is labelled Co-browse only while that engine is selected.
  const [isCoBrowse, setIsCoBrowse] = useState(false);

  const loadBrowserUseSettings = useCallback(async () => {
    try {
      const response = await api.browserUse.settings();
      const data = await response.json();
      const settings = data?.data?.settings;
      const enabled = Boolean(response.ok && data?.success !== false && settings?.enabled);
      setBrowserUseEnabled(enabled);
      setIsCoBrowse(enabled && settings?.browserBackend === 'co-browse');
    } catch {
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
