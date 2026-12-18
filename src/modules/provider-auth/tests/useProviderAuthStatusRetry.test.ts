import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useProviderAuthStatus } from '@/modules/provider-auth/hooks/useProviderAuthStatus';
import { api } from '@/shared/api';

it('keeps the newer status when a pending Codex retry outlives a refresh', async () => {
  let finishRetry!: (response: Response) => void;
  vi.spyOn(api.providers, 'authStatus')
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { finishRetry = resolve; }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { authenticated: false, configurationStatus: 'configured' } }));
  const { result } = renderHook(() => useProviderAuthStatus());
  await act(async () => {
    const older = result.current.checkProviderAuthStatus('codex');
    await result.current.refreshProviderAuthStatuses(['codex']);
    finishRetry(new Response(null, { status: 503 }));
    expect((await older).configurationStatus).toBe('configured');
  });
  expect(result.current.providerAuthStatus.codex.configurationStatus).toBe('configured');
});
