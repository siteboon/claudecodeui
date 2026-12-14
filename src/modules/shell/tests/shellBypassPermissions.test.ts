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

  it('never enables bypass for a provider without a visible toggle', () => {
    const view = renderHook(() => useShellBypassPermissions('future-provider'));

    expect(view.result.current.supportsBypassPermissions).toBe(false);
    expect(view.result.current.bypassPermissions).toBe(false);
    act(() => view.result.current.toggleBypassPermissions());
    expect(view.result.current.bypassPermissions).toBe(false);
  });
});
