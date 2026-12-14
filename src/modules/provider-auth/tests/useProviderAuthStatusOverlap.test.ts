import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { useProviderAuthStatus } from '@/modules/provider-auth/hooks/useProviderAuthStatus';

// A forced re-check after a login can overlap the first check. Whichever
// answer arrives last, the status shown must be the one from the newest check.

const pending: Array<(response: Response) => void> = [];

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      authStatus: () => new Promise<Response>((resolve) => { pending.push(resolve); }),
    },
  },
}));

const reply = (authenticated: boolean) => new Response(
  JSON.stringify({ success: true, data: { authenticated, email: authenticated ? 'dev@example.com' : null } }),
  { status: 200, headers: { 'Content-Type': 'application/json' } },
);

describe('useProviderAuthStatus overlapping checks', () => {
  it('keeps the newer status when an older check answers last', async () => {
    const { result } = renderHook(() => useProviderAuthStatus({ initialLoading: false }));

    let older!: Promise<unknown>;
    let newer!: Promise<unknown>;
    act(() => {
      older = result.current.checkProviderAuthStatus('antigravity');
      newer = result.current.checkProviderAuthStatus('antigravity', { force: true });
    });

    await act(async () => {
      pending[1](reply(true));
      await newer;
    });
    await act(async () => {
      pending[0](reply(false));
      await older;
    });

    expect(result.current.providerAuthStatus.antigravity.authenticated).toBe(true);
    expect(result.current.providerAuthStatus.antigravity.loading).toBe(false);
  });
});
