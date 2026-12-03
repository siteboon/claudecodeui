import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import ModelLibraryPanel from '@/modules/chat/modals/ModelLibraryPanel';
import type { LLMProvider, ProviderModelActions, ProviderModelsDefinition } from '@/shared/types';

/**
 * While a provider's CLI runs on Amazon Bedrock, the server lists Bedrock's
 * models and the catalog names the Region and the time of that listing. The
 * model library shows both and offers to list again.
 */

const BEDROCK_CATALOG: ProviderModelsDefinition = {
  OPTIONS: [{ value: 'openai.gpt-6-astra', label: 'GPT-6 Astra', isCustom: false }],
  DEFAULT: 'openai.gpt-6-astra',
  EFFORT_LEVELS: [],
  CUSTOM_MODELS_ONLY: false,
  BEDROCK: { region: 'us-east-1', refreshedAt: '2026-12-03T00:00:00.000Z' },
};

const BUILT_IN_CATALOG: ProviderModelsDefinition = {
  OPTIONS: [{ value: 'gpt-6-astra', label: 'GPT-6 Astra', isCustom: false }],
  DEFAULT: 'gpt-6-astra',
  EFFORT_LEVELS: [],
  CUSTOM_MODELS_ONLY: false,
};

const createActions = (refresh: ProviderModelActions['refresh']) => ({
  create: async () => {},
  update: async () => {},
  remove: async () => {},
  setCustomModelsOnly: async () => {},
  refresh,
}) satisfies ProviderModelActions;

const isShown = (text: string | RegExp) => screen.queryByText(text) !== null;

test('the model library names the Bedrock Region and the listing time, and refreshes the selected provider', async () => {
  const calls: LLMProvider[] = [];
  render(
    <ModelLibraryPanel
      initialProvider="codex"
      providerModelCatalog={{ codex: BEDROCK_CATALOG }}
      actions={createActions(async (provider) => {
        calls.push(provider);
      })}
    />,
  );

  assert.equal(isShown('Amazon Bedrock, us-east-1'), true);
  // The time is shown in the browser's own locale and zone.
  assert.equal(isShown(`Listed ${new Date('2026-12-03T00:00:00.000Z').toLocaleString()}`), true);
  assert.equal(isShown('Listed from Amazon Bedrock and read-only'), true);
  assert.equal(isShown('Maintained by CloudCLI and read-only'), false);

  fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
  await waitFor(() => assert.deepEqual(calls, ['codex']));
});

test('a listing that has not succeeded yet shows the reason over the built-in models', () => {
  render(
    <ModelLibraryPanel
      initialProvider="codex"
      providerModelCatalog={{
        codex: {
          ...BUILT_IN_CATALOG,
          BEDROCK: {
            region: 'us-east-1',
            refreshedAt: null,
            error: 'AWS profile "example-profile" has no access keys in /home/example/.aws/credentials.',
          },
        },
      }}
      actions={createActions(async () => {})}
    />,
  );

  assert.equal(isShown('Not listed yet'), true);
  assert.equal(isShown('Maintained by CloudCLI and read-only'), true);
  assert.equal(
    screen.getByRole('alert').textContent,
    'AWS profile "example-profile" has no access keys in /home/example/.aws/credentials.',
  );
  assert.notEqual(screen.queryByRole('button', { name: /Refresh/ }), null);
});

test('a refresh the server rejects shows the server message', async () => {
  render(
    <ModelLibraryPanel
      initialProvider="codex"
      providerModelCatalog={{ codex: BEDROCK_CATALOG }}
      actions={createActions(async () => {
        throw new Error('Database is locked');
      })}
    />,
  );

  fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));

  await waitFor(() => assert.equal(screen.getByRole('alert').textContent, 'Database is locked'));
});

test('a provider off Bedrock has no refresh', () => {
  render(
    <ModelLibraryPanel
      initialProvider="codex"
      providerModelCatalog={{ codex: BUILT_IN_CATALOG }}
      actions={createActions(async () => {})}
    />,
  );

  assert.equal(screen.queryByRole('button', { name: /Refresh/ }), null);
  assert.equal(isShown(/Amazon Bedrock/), false);
  assert.equal(isShown('Maintained by CloudCLI and read-only'), true);
});
