import { useCallback, useRef, useState } from 'react';

import { PROVIDER_PERMISSION_PREFERENCE_KEYS } from '@/shared/constants';
import { readUserPreference } from '@/shared/userSettings';

type ShellBypassProvider = 'claude' | 'antigravity';
type ShellBypassOverrides = Partial<Record<ShellBypassProvider, boolean>>;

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
  // Per-provider toggles made in this Shell instance; absent entries read live
  // user preferences so startup hydration cannot mismatch provider and bypass.
  const [overrides, setOverrides] = useState<ShellBypassOverrides>({});
  const overridesRef = useRef<ShellBypassOverrides>({});

  const getBypassPermissionsForProvider = useCallback((targetProvider: string): boolean => {
    if (!isShellBypassProvider(targetProvider)) {
      return false;
    }
    const override = overridesRef.current[targetProvider];
    return override !== undefined ? override : readProviderBypassPermission(targetProvider);
  }, []);

  const supportsBypassPermissions = isShellBypassProvider(provider);
  const bypassPermissions = supportsBypassPermissions
    ? (overrides[provider] !== undefined ? overrides[provider]! : readProviderBypassPermission(provider))
    : false;

  const toggleBypassPermissions = useCallback(() => {
    if (!isShellBypassProvider(provider)) {
      return;
    }
    const currentValue = overridesRef.current[provider] !== undefined
      ? overridesRef.current[provider]!
      : readProviderBypassPermission(provider);
    const nextOverrides: ShellBypassOverrides = {
      ...overridesRef.current,
      [provider]: !currentValue,
    };
    overridesRef.current = nextOverrides;
    setOverrides(nextOverrides);
  }, [provider]);

  return {
    bypassPermissions,
    supportsBypassPermissions,
    toggleBypassPermissions,
    getBypassPermissionsForProvider,
  };
}
