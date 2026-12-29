import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';
import type { ProviderModelsDefinition } from '@/shared/types';

/**
 * The server's Codex catalog is the list the Codex CLI reports for the account
 * signed in, and its DEFAULT is one of those models. A model the account is not
 * offered fails on its first message, without a reply. These tests pin the
 * client half: a Codex user's composer lands on the catalog default, both in a
 * new browser and in one that remembered a model the catalog does not list.
 */

// An account that is offered two models, neither of them the fallback default.
const CODEX_CATALOG: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'gpt-6-luna', label: 'GPT-6 Luna' },
    { value: 'gpt-5.6-luna', label: 'GPT-5.6 Luna' },
  ],
  DEFAULT: 'gpt-6-luna',
};

// What GET /api/providers/codex/models answers with; null keeps the catalog
// unloaded, which is the window the composer's pre-catalog fallback covers.
let codexCatalog: ProviderModelsDefinition | null = null;

const okJson = (data: unknown) => Promise.resolve({
  ok: true,
  json: async () => data,
});

vi.mock('@/shared/api', () => ({
  api: {
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models: (provider: string) => okJson({
        success: true,
        data: provider === 'codex' && codexCatalog ? { models: codexCatalog } : null,
      }),
      capabilities: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveEffort: () => okJson({ success: true, data: null }),
    },
  },
}));

const renderCodexProviderState = async () => {
  // The provider follows the user through the preference store, while the
  // per-provider model is per-browser localStorage.
  writeUserPreference('selectedProvider', 'codex');
  const { useChatProviderState } = await import(
    '@/modules/chat/hooks/useChatProviderState'
  );
  return renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );
};

beforeEach(() => {
  localStorage.clear();
  resetUserPreferences();
  codexCatalog = null;
});

afterEach(() => {
  vi.resetModules();
});

test('a new browser starts Codex chats on the fallback default before the catalog loads', async () => {
  const { result } = await renderCodexProviderState();

  await waitFor(() => {
    assert.equal(result.current.provider, 'codex');
  });
  assert.equal(result.current.currentProviderModel, 'gpt-6.3-astra');
});

test('a new browser moves to the catalog default when the account is not offered the fallback default', async () => {
  codexCatalog = CODEX_CATALOG;

  const { result } = await renderCodexProviderState();

  await waitFor(() => {
    assert.equal(result.current.providerModelCatalog.codex?.DEFAULT, 'gpt-6-luna');
    assert.equal(result.current.currentProviderModel, 'gpt-6-luna');
  });
});

test('a browser that remembered a model the catalog does not list moves to the catalog default', async () => {
  localStorage.setItem('codex-model', 'gpt-5.6-sol');
  codexCatalog = CODEX_CATALOG;

  const { result } = await renderCodexProviderState();

  await waitFor(() => {
    assert.equal(result.current.providerModelCatalog.codex?.DEFAULT, 'gpt-6-luna');
    assert.equal(result.current.currentProviderModel, 'gpt-6-luna');
  });
  assert.equal(localStorage.getItem('codex-model'), 'gpt-6-luna');
});
