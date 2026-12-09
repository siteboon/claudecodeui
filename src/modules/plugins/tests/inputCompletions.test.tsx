import assert from 'node:assert/strict';

import { beforeEach, describe, it, vi } from 'vitest';

import type { Plugin, ProviderModelsDefinition } from '@/shared/types';
import type * as LoaderModule from '@/modules/plugins/tool-renderers/loadToolRendererModule';
import type { PluginCompletionContext, PluginCompletionHostApi, PluginToolRendererModule } from '@/modules/plugins/tool-renderers/loadToolRendererModule';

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
});

describe('fetchPluginCompletions', () => {
  it('exposes loaded and fallback provider models and isolates a failing plugin', async () => {
    let providers: Awaited<ReturnType<PluginCompletionHostApi['listProviders']>> = [];
    testState.modules.set('good', {
      getInputCompletions: async (_context, host) => {
        providers = await host.listProviders();
        return [{ id: 'one', label: '#codex', insertText: '#codex ' }, { id: 'one', label: 'duplicate', insertText: 'x' }];
      },
    });
    testState.modules.set('bad', { getInputCompletions: async () => { throw new Error('broken'); } });
    testState.modelResponses.set('claude', { success: true, data: { models: { OPTIONS: [{ value: 'sonnet', label: 'Sonnet' }], DEFAULT: 'sonnet' } } });

    const items = await fetchPluginCompletions({
      plugins: [plugin('good'), plugin('bad')],
      context: { trigger: '#', query: '', textBeforeCursor: '#', project: null, sessionId: null, provider: null },
      providerModelCatalog: { codex: { OPTIONS: [{ value: 'gpt-6', label: 'GPT-6' }], DEFAULT: 'gpt-6' } },
    });

    assert.deepEqual(items.map(item => item.id), ['one']);
    assert.deepEqual(providers.find(entry => entry.id === 'codex')?.models, [{ value: 'gpt-6', label: 'GPT-6' }]);
    assert.deepEqual(providers.find(entry => entry.id === 'claude')?.models, [{ value: 'sonnet', label: 'Sonnet' }]);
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
