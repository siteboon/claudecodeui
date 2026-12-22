import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * The four per-provider default models used to be four useState slots with four
 * copy-pasted reconciliation effects and a four-branch setter. They are now one
 * Record with one loop. These tests pin the behaviour that has to survive that:
 * each provider keeps its own model, under its own storage key, and choosing a
 * model persists it.
 */

const okJson = (data: unknown) => Promise.resolve({
  ok: true,
  json: async () => data,
});

vi.mock('@/shared/api', () => ({
  api: {
    // The preference store PATCHes through api.user; it is stubbed rather than
    // exercised here, which keeps these tests about the model record.
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: () => okJson({ success: true, data: null }),
      capabilities: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveEffort: () => okJson({ success: true, data: null }),
      createModel: () => okJson({ success: true, data: null }),
      updateModel: () => okJson({ success: true, data: null }),
      removeModel: () => okJson({ success: true, data: null }),
    },
  },
}));

const renderProviderState = async () => {
  const { useChatProviderState } = await import(
    '@/modules/chat/hooks/useChatProviderState'
  );
  return renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );
};

beforeEach(() => {
  localStorage.clear();
  // The preference store is a module-level singleton, so its in-memory copy
  // outlives localStorage.clear() and would leak one test's writes into the next.
  resetUserPreferences();
});

afterEach(() => {
  vi.resetModules();
});

test('each provider gets its own model from its own storage key', async () => {
  localStorage.setItem('claude-model', 'claude-stored');
  localStorage.setItem('cursor-model', 'cursor-stored');
  localStorage.setItem('codex-model', 'codex-stored');
  localStorage.setItem('opencode-model', 'opencode-stored');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.providerModels.claude, 'claude-stored');
  });
  assert.equal(result.current.providerModels.cursor, 'cursor-stored');
  assert.equal(result.current.providerModels.codex, 'codex-stored');
  assert.equal(result.current.providerModels.opencode, 'opencode-stored');
});

test('a provider with no stored model falls back to its own default, not another provider’s', async () => {
  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  const models = result.current.providerModels;
  assert.equal(
    new Set(Object.values(models)).size,
    Object.keys(models).length,
    'each provider must have a distinct default model',
  );
});

test('choosing a model persists it under that provider’s key only', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.codex);
  });
  const claudeBefore = result.current.providerModels.claude;

  act(() => {
    result.current.setStoredProviderModel('codex', 'codex-chosen');
  });

  assert.equal(result.current.providerModels.codex, 'codex-chosen');
  assert.equal(localStorage.getItem('codex-model'), 'codex-chosen');
  assert.equal(
    result.current.providerModels.claude,
    claudeBefore,
    'setting one provider must not disturb another',
  );
  assert.equal(localStorage.getItem('claude-model'), null);
});

test('setting the same model twice keeps the record identity stable', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });
  const afterFirst = result.current.providerModels;

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });

  assert.equal(
    result.current.providerModels,
    afterFirst,
    'a no-op write must not allocate a new record and wake consumers',
  );
});

test('the active provider’s model is what currentProviderModel reports', async () => {
  // The provider selection is a stored preference; the per-provider model is
  // still a plain localStorage key.
  writeUserPreference('selectedProvider', 'cursor');
  localStorage.setItem('cursor-model', 'cursor-active');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.provider, 'cursor');
  });
  assert.equal(result.current.currentProviderModel, 'cursor-active');
});

test.each(['codex', 'claude'] as const)('%s refreshes on focus and visible intervals without changing a supported selection', async (provider) => {
  writeUserPreference('selectedProvider', provider);
  const { api } = await import('@/shared/api');
  const catalog = {
    OPTIONS: [{ value: 'cli-model', label: 'CLI Model' }],
    DEFAULT: 'cli-model',
  };
  const models = vi.spyOn(api.providers, 'models').mockImplementation(async () => ({
    ok: true,
    json: async () => ({ success: true, data: { models: catalog } }),
  } as Response));
  const interval = vi.spyOn(window, 'setInterval');
  const clearInterval = vi.spyOn(window, 'clearInterval');
  const { result, unmount } = await renderProviderState();
  await waitFor(() => {
    assert.equal(result.current.currentProviderModel, 'cli-model');
    assert.ok(interval.mock.calls.some((call) => call[1] === 60_000));
  });
  const timerIndex = interval.mock.calls.findIndex((call) => call[1] === 60_000);
  const refresh = interval.mock.calls[timerIndex][0] as () => void;
  catalog.OPTIONS = [...catalog.OPTIONS, { value: 'future-model', label: 'Future Model' }];

  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => {
    assert.equal(result.current.currentProviderModelOptions.length, 2);
  });
  assert.equal(result.current.currentProviderModel, 'cli-model');
  assert.equal(result.current.providerModelsLoading, false);

  models.mockClear();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => { refresh(); });
  assert.equal(models.mock.calls.length, 0);
  visibility.mockReturnValue('visible');
  await act(async () => { refresh(); });
  assert.deepEqual(models.mock.calls, [[provider]]);

  models.mockRejectedValueOnce(new Error('Offline'));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  assert.equal(result.current.currentProviderModelOptions.length, 2);
  assert.equal(result.current.currentProviderModel, 'cli-model');

  unmount();
  assert.ok(clearInterval.mock.calls.some((call) => call[0] === interval.mock.results[timerIndex].value));
  models.mockClear();
  window.dispatchEvent(new Event('focus'));
  assert.equal(models.mock.calls.length, 0);
});

test.each(['codex', 'claude'] as const)('an older %s refresh cannot overwrite a custom model mutation', async (provider) => {
  writeUserPreference('selectedProvider', provider);
  const { api } = await import('@/shared/api');
  const initial = { OPTIONS: [{ value: 'cli-model', label: 'CLI Model' }], DEFAULT: 'cli-model' };
  const updated = { ...initial, OPTIONS: [...initial.OPTIONS, { value: 'custom-model', label: 'Custom' }] };
  const models = vi.spyOn(api.providers, 'models').mockImplementation(async () => ({
    ok: true, json: async () => ({ success: true, data: { models: initial } }),
  } as Response));
  vi.spyOn(api.providers, 'createModel').mockResolvedValue({
    ok: true, json: async () => ({ success: true, data: { model: updated.OPTIONS[1], models: updated } }),
  } as Response);
  const { result, unmount } = await renderProviderState();
  await waitFor(() => assert.equal(result.current.providerModelsLoading, false));
  await waitFor(() => assert.equal(result.current.currentProviderModel, 'cli-model'));

  let finishRefresh!: (value: Response) => void;
  models.mockImplementationOnce(() => new Promise<Response>((resolve) => { finishRefresh = resolve; }));
  act(() => { window.dispatchEvent(new Event('focus')); });
  await act(async () => { await result.current.providerModelActions.create(provider, { model: 'custom-model', id: 'custom-model' }); });
  assert.equal(result.current.currentProviderModelOptions.length, 2);
  await act(async () => { finishRefresh({ ok: true, json: async () => ({ success: true, data: { models: initial } }) } as Response); });
  assert.equal(result.current.currentProviderModelOptions.length, 2);
  assert.equal(result.current.currentProviderModel, 'cli-model');
  const refreshed = { ...updated, OPTIONS: [...updated.OPTIONS, { value: 'new-cli-model', label: 'New CLI Model' }] };
  models.mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { models: refreshed } }) } as Response);
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  await waitFor(() => assert.equal(result.current.currentProviderModelOptions.length, 3));
  unmount();
});
