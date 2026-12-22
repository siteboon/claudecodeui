import { act, render, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ProviderLoginModal from '@/modules/provider-auth/ProviderLoginModal';
import { useProviderAuthStatus } from '@/modules/provider-auth/hooks/useProviderAuthStatus';

const authStatusSpy = vi.fn();
const standaloneShellPropsSpy = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      authStatus: (...args: unknown[]) => authStatusSpy(...args),
    },
  },
}));

vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: (props: Record<string, unknown>) => {
    standaloneShellPropsSpy(props);
    return null;
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('Antigravity provider-auth login and forced status refresh', () => {
  beforeEach(() => {
    authStatusSpy.mockReset();
    standaloneShellPropsSpy.mockReset();
    authStatusSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: {
            installed: true,
            provider: 'antigravity',
            authenticated: true,
            email: 'Google AI Pro',
            method: 'agy',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
  });

  it('forwards { force: true } when re-checking auth status after login', async () => {
    const { result } = renderHook(() => useProviderAuthStatus({ initialLoading: false }));

    await act(async () => {
      await result.current.checkProviderAuthStatus('antigravity', { force: true });
    });

    expect(authStatusSpy).toHaveBeenCalledWith('antigravity', { force: true });
    expect(result.current.providerAuthStatus.antigravity.authenticated).toBe(true);
  });

  it('passes provider="antigravity" to StandaloneShell so the server resolves the agy binary', () => {
    render(
      <ProviderLoginModal
        isOpen={true}
        onClose={() => {}}
        provider="antigravity"
      />,
    );

    expect(standaloneShellPropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'antigravity',
        command: 'agy',
        minimal: true,
      }),
    );
  });
});
