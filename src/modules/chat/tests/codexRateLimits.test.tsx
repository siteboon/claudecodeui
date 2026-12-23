import { act, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import type { LLMProvider } from '@/shared/types';

const renderModal = (provider: LLMProvider, payloadProvider = provider) => (
  <CommandResultModal
    activeProvider={provider}
    activeProviderModel="test-model"
    payload={{ kind: 'cost', data: { provider: payloadProvider, tokenUsage: { used: 1234 } } }}
    onClose={vi.fn()}
    providerModelCatalog={{}}
    providerModelActions={{
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      setCustomModelsOnly: vi.fn(),
      refresh: vi.fn(),
    }}
    savesPickOnSession={() => false}
    onSelectProviderModel={vi.fn()}
  />
);

const limitsResponse = () => Response.json({
  success: true,
  data: {
    windows: [
      { key: 'primary', usedPercent: 17.5, minutes: 300, resetsAt: '2027-01-15T08:00:00.000Z' },
      { key: 'secondary', usedPercent: 24, minutes: 10080, resetsAt: null },
    ],
  },
});

afterEach(() => vi.unstubAllGlobals());

test('the Codex token modal displays subscription windows alongside session token usage', async () => {
  const fetchLimits = vi.fn(async () => limitsResponse());
  vi.stubGlobal('fetch', fetchLimits);
  render(renderModal('codex'));

  const limits = screen.getByRole('region', { name: 'Codex subscription limits' });
  expect(await within(limits).findByRole('progressbar', { name: '5-hour window' })).toHaveProperty('value', 17.5);
  expect(within(limits).getByRole('progressbar', { name: '7-day window' })).toHaveProperty('value', 24);
  expect(limits.querySelector('time')?.dateTime).toBe('2027-01-15T08:00:00.000Z');
  expect(screen.getByText('Total tokens used')).toBeTruthy();
  expect(fetchLimits).toHaveBeenCalledWith(
    '/api/providers/codex/rate-limits',
    expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }),
  );
});

test('Claude never requests Codex limits and changing providers discards an in-flight Codex response', async () => {
  let resolveLimits!: (response: Response) => void;
  const fetchLimits = vi.fn((_url: string, _options: RequestInit) => new Promise<Response>((resolve) => {
    resolveLimits = resolve;
  }));
  vi.stubGlobal('fetch', fetchLimits);
  const view = render(renderModal('claude'));
  expect(fetchLimits).not.toHaveBeenCalled();

  view.rerender(renderModal('codex'));
  expect(fetchLimits).toHaveBeenCalledTimes(1);
  const signal = fetchLimits.mock.calls[0]?.[1].signal;
  view.rerender(renderModal('claude', 'codex'));
  expect(signal?.aborted).toBe(true);

  await act(async () => resolveLimits(limitsResponse()));
  expect(screen.queryByRole('region', { name: 'Codex subscription limits' })).toBeNull();
  expect(fetchLimits).toHaveBeenCalledTimes(1);
});
