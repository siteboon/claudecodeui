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
  // The choice each provider's CLI was last launched with. The header shows this,
  // not the saved default, so changing the setting elsewhere does not relabel a
  // running CLI; the next launch picks the saved value up again.
  const [launched, setLaunched] = useState<ShellBypassOverrides>({});
  const launchedRef = useRef<ShellBypassOverrides>({});

  const readNextLaunchChoice = useCallback((targetProvider: ShellBypassProvider): boolean => {
    const override = overridesRef.current[targetProvider];
    return override !== undefined ? override : readProviderBypassPermission(targetProvider);
  }, []);

  /** Called when a CLI is (re)launched: returns its bypass flag and records it as the active choice. */
  const getBypassPermissionsForProvider = useCallback((targetProvider: string): boolean => {
    if (!isShellBypassProvider(targetProvider)) {
      return false;
    }
    const value = readNextLaunchChoice(targetProvider);
    if (launchedRef.current[targetProvider] !== value) {
      launchedRef.current = { ...launchedRef.current, [targetProvider]: value };
      setLaunched(launchedRef.current);
    }
    return value;
  }, [readNextLaunchChoice]);

  const supportsBypassPermissions = isShellBypassProvider(provider);
  const bypassPermissions = supportsBypassPermissions
    ? (launched[provider] ?? overrides[provider] ?? readProviderBypassPermission(provider))
    : false;

  const toggleBypassPermissions = useCallback(() => {
    if (!isShellBypassProvider(provider)) {
      return;
    }
    // Flip what the header shows: the running CLI's choice when there is one.
    const currentValue = launchedRef.current[provider] ?? readNextLaunchChoice(provider);
    const nextOverrides: ShellBypassOverrides = {
      ...overridesRef.current,
      [provider]: !currentValue,
    };
    overridesRef.current = nextOverrides;
    setOverrides(nextOverrides);
    // The toggle restarts a running CLI with the new choice (or applies at the next
    // launch), so show the new choice now; the relaunch records it again.
    const { [provider]: _replaced, ...otherLaunched } = launchedRef.current;
    launchedRef.current = otherLaunched;
    setLaunched(otherLaunched);
  }, [provider, readNextLaunchChoice]);

  return {
    bypassPermissions,
    supportsBypassPermissions,
    toggleBypassPermissions,
    getBypassPermissionsForProvider,
  };
}
