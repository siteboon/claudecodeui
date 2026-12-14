import { useCallback, useState } from 'react';

import { PROVIDER_PERMISSION_PREFERENCE_KEYS } from '@/shared/constants';
import { readUserPreference } from '@/shared/userSettings';

type ShellBypassProvider = 'claude' | 'antigravity';
type ShellBypassPermissions = Record<ShellBypassProvider, boolean>;

function isShellBypassProvider(provider: string): provider is ShellBypassProvider {
  return provider === 'claude' || provider === 'antigravity';
}

function readProviderBypassPermission(provider: ShellBypassProvider): boolean {
  const settings = readUserPreference<{ skipPermissions?: unknown }>(
    PROVIDER_PERMISSION_PREFERENCE_KEYS[provider],
    {},
  );
  return settings.skipPermissions === true;
}

/** Keeps launch-time bypass choices isolated between the CLIs that support them. */
export function useShellBypassPermissions(provider: string) {
  const [permissions, setPermissions] = useState<ShellBypassPermissions>(() => ({
    claude: readProviderBypassPermission('claude'),
    antigravity: readProviderBypassPermission('antigravity'),
  }));
  const supportsBypassPermissions = isShellBypassProvider(provider);
  const bypassPermissions = supportsBypassPermissions ? permissions[provider] : false;

  const toggleBypassPermissions = useCallback(() => {
    if (!isShellBypassProvider(provider)) {
      return;
    }
    setPermissions((current) => ({
      ...current,
      [provider]: !current[provider],
    }));
  }, [provider]);

  return { bypassPermissions, supportsBypassPermissions, toggleBypassPermissions };
}
