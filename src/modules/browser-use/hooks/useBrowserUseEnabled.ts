import { useCallback, useEffect, useState } from 'react';

import { api } from '@/shared/api';

/**
 * Tracks whether the Browser Use workspace is enabled in server settings.
 * Null until the settings have answered once, so that a caller can tell "off"
 * from "not known yet": the workspace keeps a saved Browser panel open through
 * a reload on the first, and closes it only on the second.
 */
export function useBrowserUseEnabled(): boolean | null {
  // Whether the server has Browser Use on; null while the first answer is on its way.
  const [browserUseEnabled, setBrowserUseEnabled] = useState<boolean | null>(null);

  const loadBrowserUseSettings = useCallback(async () => {
    try {
      const response = await api.browserUse.settings();
      const data = await response.json();
      setBrowserUseEnabled(Boolean(
        response.ok
        && data?.success !== false
        && data?.data?.settings?.enabled,
      ));
    } catch {
      setBrowserUseEnabled(false);
    }
  }, []);

  useEffect(() => {
    void loadBrowserUseSettings();
    window.addEventListener('browserUseSettingsChanged', loadBrowserUseSettings);
    return () => window.removeEventListener('browserUseSettingsChanged', loadBrowserUseSettings);
  }, [loadBrowserUseSettings]);

  return browserUseEnabled;
}
