import assert from 'node:assert/strict';

import { afterEach, test } from 'vitest';

import { providerModelStorageKey, readStoredProviderModel } from '@/modules/chat/utils/chatStorage';

/**
 * The Shell tab starts the Claude CLI on the model the chat composer last
 * picked. It reads the composer's own per-provider key, so these tests pin
 * that both sides use the same key.
 */

afterEach(() => {
  localStorage.clear();
});

test('reads the model the composer stored for a provider', () => {
  localStorage.setItem('claude-model', 'claude-opus-5-5');
  localStorage.setItem('codex-model', 'gpt-5.6-sol');

  assert.equal(providerModelStorageKey('claude'), 'claude-model');
  assert.equal(readStoredProviderModel('claude'), 'claude-opus-5-5');
  assert.equal(readStoredProviderModel('codex'), 'gpt-5.6-sol');
});

test('returns null when the composer stored no model yet', () => {
  assert.equal(readStoredProviderModel('claude'), null);
});
