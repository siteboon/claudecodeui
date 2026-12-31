import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test, vi } from 'vitest';

import { useBrowserUseEnabled } from '@/modules/browser-use/hooks/useBrowserUseEnabled';

const settingsRequest = vi.hoisted(() => vi.fn());

vi.mock('@/shared/api', () => ({ api: { browserUse: { settings: settingsRequest } } }));

const answer = (browserBackend: string) => ({
  ok: true,
  json: async () => ({ success: true, data: { settings: { enabled: true, browserBackend } } }),
});

test('the tab keeps the engine that was chosen last when an older answer arrives after it', async () => {
  const answers: Array<(response: unknown) => void> = [];
  settingsRequest.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
  const { result } = renderHook(() => useBrowserUseEnabled());
  act(() => { window.dispatchEvent(new Event('browserUseSettingsChanged')); });
  assert.equal(answers.length, 2);

  await act(async () => answers[1](answer('co-browse')));
  assert.deepEqual(result.current, { browserUseEnabled: true, isCoBrowse: true });

  await act(async () => answers[0](answer('playwright')));
  assert.deepEqual(result.current, { browserUseEnabled: true, isCoBrowse: true });
});
