import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useShellBypassPermissions } from '@/modules/shell/hooks/useShellBypassPermissions';
import { readUserPreference } from '@/shared/userSettings';

vi.mock('@/shared/userSettings', () => ({
  readUserPreference: vi.fn(),
}));

const readPreference = vi.mocked(readUserPreference);

describe('useShellBypassPermissions', () => {
  beforeEach(() => {
    readPreference.mockImplementation((key, fallback) => {
      if (key === 'claudePermissions') return { skipPermissions: true } as typeof fallback;
      if (key === 'antigravityPermissions') return { skipPermissions: false } as typeof fallback;
      return fallback;
    });
  });

  it('does not inherit Claude skipPermissions when switching to Antigravity', () => {
    const view = renderHook(
      ({ provider }) => useShellBypassPermissions(provider),
      { initialProps: { provider: 'claude' } },
    );

    expect(view.result.current.bypassPermissions).toBe(true);
    expect(view.result.current.supportsBypassPermissions).toBe(true);

    view.rerender({ provider: 'antigravity' });
    expect(view.result.current.bypassPermissions).toBe(false);

    act(() => view.result.current.toggleBypassPermissions());
    expect(view.result.current.bypassPermissions).toBe(true);

    view.rerender({ provider: 'claude' });
    expect(view.result.current.bypassPermissions).toBe(true);
  });

  it('reads the bypass setting for the target provider on demand without needing a re-render', () => {
    const view = renderHook(() => useShellBypassPermissions('claude'));

    expect(view.result.current.bypassPermissions).toBe(true);
    // Simulates startup hydration switching selectedProvider to antigravity
    // before Shell re-renders: querying the launched provider returns false, not Claude's true.
    expect(view.result.current.getBypassPermissionsForProvider('antigravity')).toBe(false);
    expect(view.result.current.getBypassPermissionsForProvider('claude')).toBe(true);
    expect(view.result.current.getBypassPermissionsForProvider('codex')).toBe(false);
  });

  it('never enables bypass for a provider without a visible toggle', () => {
    const view = renderHook(() => useShellBypassPermissions('future-provider'));

    expect(view.result.current.supportsBypassPermissions).toBe(false);
    expect(view.result.current.bypassPermissions).toBe(false);
    act(() => view.result.current.toggleBypassPermissions());
    expect(view.result.current.bypassPermissions).toBe(false);
  });

  it('keeps showing the launch-time choice when the saved setting changes under a running CLI', () => {
    const view = renderHook(() => useShellBypassPermissions('claude'));

    act(() => {
      expect(view.result.current.getBypassPermissionsForProvider('claude')).toBe(true);
    });

    // The user turns skip permissions off in Settings; the running CLI keeps bypass.
    readPreference.mockImplementation((key, fallback) => (
      key === 'claudePermissions' ? { skipPermissions: false } as typeof fallback : fallback
    ));
    view.rerender();
    expect(view.result.current.bypassPermissions).toBe(true);

    // The toggle flips the active choice, and the restart launches with it.
    act(() => view.result.current.toggleBypassPermissions());
    expect(view.result.current.bypassPermissions).toBe(false);
    act(() => {
      expect(view.result.current.getBypassPermissionsForProvider('claude')).toBe(false);
    });
    expect(view.result.current.bypassPermissions).toBe(false);
  });

  it('applies the saved setting again at the next launch', () => {
    const view = renderHook(() => useShellBypassPermissions('claude'));
    act(() => { view.result.current.getBypassPermissionsForProvider('claude'); });

    readPreference.mockImplementation((key, fallback) => (
      key === 'claudePermissions' ? { skipPermissions: false } as typeof fallback : fallback
    ));
    act(() => {
      expect(view.result.current.getBypassPermissionsForProvider('claude')).toBe(false);
    });
    expect(view.result.current.bypassPermissions).toBe(false);
  });
});
