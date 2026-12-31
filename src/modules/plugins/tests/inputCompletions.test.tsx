import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, it, vi } from 'vitest';

import type { Plugin, ProviderModelsDefinition } from '@/shared/types';
import type * as LoaderModule from '@/modules/plugins/tool-renderers/loadToolRendererModule';
import type { PluginCompletionContext, PluginCompletionHostApi, PluginToolRendererModule } from '@/modules/plugins/tool-renderers/loadToolRendererModule';
import { PluginCompletionMenu } from '@/modules/plugins/input-completions/PluginCompletionMenu';

const testState = vi.hoisted(() => ({
  modules: new Map<string, PluginToolRendererModule>(),
  modelResponses: new Map<string, unknown>(),
}));

vi.mock('@/modules/plugins/tool-renderers/loadToolRendererModule', async (importOriginal) => {
  const actual = await importOriginal<typeof LoaderModule>();
  return {
    ...actual,
    loadToolRendererModule: vi.fn(async (name: string) => {
      const module = testState.modules.get(name);
      if (!module) throw new Error('load failed');
      return module;
    }),
  };
});

vi.mock('@/shared/api', () => ({
  api: {
    plugins: { rpc: vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) })) },
    providers: {
      models: vi.fn(async (provider: string) => ({
        ok: testState.modelResponses.has(provider),
        json: async () => testState.modelResponses.get(provider),
      })),
    },
  },
}));

const { matchPluginInputCompletion } = await import('@/modules/plugins/input-completions/matchInputCompletion');
const { fetchPluginCompletions } = await import('@/modules/plugins/input-completions/fetchPluginCompletions');

const plugin = (name: string, position: 'line-start' | 'anywhere' = 'line-start'): Plugin => ({
  name,
  displayName: name,
  version: '1.0.0',
  description: '',
  author: '',
  icon: 'Puzzle',
  type: 'module',
  slot: 'tab',
  entry: 'dist/index.js',
  server: null,
  permissions: [],
  inputCompletions: [{ trigger: '#', position }],
  enabled: true,
  serverRunning: false,
  dirName: name,
  repoUrl: null,
});

beforeEach(() => {
  testState.modules.clear();
  testState.modelResponses.clear();
});

describe('matchPluginInputCompletion', () => {
  it('matches line-start tokens with leading whitespace and preserves the exact token start', () => {
    const installed = [plugin('one')];
    assert.deepEqual(matchPluginInputCompletion(installed, '#'), { trigger: '#', query: '', tokenStart: 0, plugins: installed });
    assert.equal(matchPluginInputCompletion(installed, '  #codex:')?.tokenStart, 2);
    assert.equal(matchPluginInputCompletion(installed, '#agy:neon')?.query, 'agy:neon');
  });

  it('rejects prose and headings, while anywhere declarations accept a token after whitespace', () => {
    assert.equal(matchPluginInputCompletion([plugin('line')], 'foo #codex'), null);
    assert.equal(matchPluginInputCompletion([plugin('line')], '# Heading'), null);
    assert.deepEqual(matchPluginInputCompletion([plugin('any', 'anywhere')], 'foo #cod')?.query, 'cod');
  });

  it('computes tokenStart from captured lengths when the trigger repeats in the query', () => {
    const linePlugins = [plugin('line')];
    const anywherePlugins = [plugin('any', 'anywhere')];

    assert.deepEqual(matchPluginInputCompletion(linePlugins, '#a#b'), {
      trigger: '#',
      query: 'a#b',
      tokenStart: 0,
      plugins: linePlugins,
    });
    assert.deepEqual(matchPluginInputCompletion(anywherePlugins, 'foo #a#b'), {
      trigger: '#',
      query: 'a#b',
      tokenStart: 4,
      plugins: anywherePlugins,
    });
  });
});

describe('fetchPluginCompletions', () => {
  it('exposes loaded and fallback provider models without inferring availability and isolates a failing plugin', async () => {
    let providers: Awaited<ReturnType<PluginCompletionHostApi['listProviders']>> = [];
    testState.modules.set('good', {
      getInputCompletions: async (_context, host) => {
        providers = await host.listProviders();
        return [{ id: 'one', label: '#codex', insertText: '#codex ' }, { id: 'one', label: 'duplicate', insertText: 'x' }];
      },
    });
    testState.modules.set('bad', { getInputCompletions: async () => { throw new Error('broken'); } });
    testState.modelResponses.set('claude', { success: true, data: { models: { OPTIONS: [{ value: 'sonnet', label: 'Sonnet' }], DEFAULT: 'sonnet' } } });
    testState.modelResponses.set('cursor', { success: true, data: { models: { OPTIONS: [{ value: 'auto', label: 'Auto' }], DEFAULT: 'auto' } } });

    const items = await fetchPluginCompletions({
      plugins: [plugin('good'), plugin('bad')],
      context: { trigger: '#', query: '', textBeforeCursor: '#', project: null, sessionId: null, provider: null },
      providerModelCatalog: { codex: { OPTIONS: [{ value: 'gpt-6', label: 'GPT-6' }], DEFAULT: 'gpt-6' } },
    });

    assert.deepEqual(items.map(item => item.id), ['one']);
    const codex = providers.find(entry => entry.id === 'codex');
    const claude = providers.find(entry => entry.id === 'claude');
    const cursor = providers.find(entry => entry.id === 'cursor');
    assert.deepEqual(codex?.models, [{ value: 'gpt-6', label: 'GPT-6' }]);
    assert.deepEqual(claude?.models, [{ value: 'sonnet', label: 'Sonnet' }]);
    assert.deepEqual(cursor?.models, [{ value: 'auto', label: 'Auto' }]);
    assert.equal(codex?.available, undefined);
    assert.equal(claude?.available, undefined);
    assert.equal(cursor?.available, undefined);
  });

  it('bounds hanging plugins with a timeout while preserving successful plugin results', async () => {
    testState.modules.set('fast', {
      getInputCompletions: async () => [{ id: 'fast-item', label: 'Fast', insertText: '#fast ' }],
    });
    testState.modules.set('hanging', {
      getInputCompletions: () => new Promise(() => {}),
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const items = await fetchPluginCompletions({
        plugins: [plugin('fast'), plugin('hanging')],
        context: { trigger: '#', query: '', textBeforeCursor: '#', project: null, sessionId: null, provider: null },
        timeoutMs: 25,
      });

      assert.deepEqual(items.map(item => item.id), ['fast-item']);
      assert.equal(warnSpy.mock.calls.length, 1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('supports CoAgent-style provider and provider:model completion levels', async () => {
    const coagentCompletion = async (context: PluginCompletionContext, host: PluginCompletionHostApi) => {
      const providers = await host.listProviders();
      const query = context.query;
      if (!query.includes(':')) return providers.filter(p => p.id.startsWith(query)).map(p => ({ id: p.id, label: `#${p.id}`, insertText: `#${p.id} ` }));
      const [provider, modelQuery] = query.split(':');
      return (providers.find(p => p.id === provider)?.models ?? []).filter(m => m.value.includes(modelQuery)).map(m => ({ id: m.value, label: `#${provider}:${m.value}`, insertText: `#${provider}:${m.value} ` }));
    };
    testState.modules.set('coagent', { getInputCompletions: coagentCompletion });
    const catalog: { codex: ProviderModelsDefinition } = { codex: { OPTIONS: [{ value: 'gpt-6-sol', label: 'GPT 6 Sol' }], DEFAULT: 'gpt-6-sol' } };
    const base = { plugins: [plugin('coagent')], providerModelCatalog: catalog };
    const first = await fetchPluginCompletions({ ...base, context: { trigger: '#', query: 'cod', textBeforeCursor: '#cod', project: null, sessionId: null, provider: null } });
    const second = await fetchPluginCompletions({ ...base, context: { trigger: '#', query: 'codex:gpt', textBeforeCursor: '#codex:gpt', project: null, sessionId: null, provider: null } });
    assert.equal(first[0]?.insertText, '#codex ');
    assert.equal(second[0]?.insertText, '#codex:gpt-6-sol ');
  });
});

describe('PluginCompletionMenu', () => {
  it('marks the popup as an Escape-owned listbox and exposes option selection to assistive technology', () => {
    render(
      <PluginCompletionMenu
        isOpen
        selectedIndex={1}
        listboxId="plugin-completions"
        getOptionId={(index) => `plugin-completions-option-${index}`}
        onSelect={() => {}}
        items={[
          { id: 'a', label: 'Alpha', insertText: '#alpha ', group: 'Agents' },
          { id: 'b', label: 'Beta', insertText: '#beta ', group: 'Agents' },
        ]}
      />,
    );

    const listbox = screen.getByRole('listbox');
    assert.equal(listbox.id, 'plugin-completions');
    assert.equal(listbox.hasAttribute('data-escape-layer'), true);

    const options = screen.getAllByRole('option');
    assert.equal(options.length, 2);
    assert.equal(options[0].id, 'plugin-completions-option-0');
    assert.equal(options[0].getAttribute('aria-selected'), 'false');
    assert.equal(options[1].id, 'plugin-completions-option-1');
    assert.equal(options[1].getAttribute('aria-selected'), 'true');
  });
});
