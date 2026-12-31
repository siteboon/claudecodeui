import { api } from '@/shared/api';
import type { LLMProvider, Plugin, ProviderModelsDefinition } from '@/shared/types';
import { loadToolRendererModule } from '@/modules/plugins/tool-renderers/loadToolRendererModule';
import type {
  PluginCompletionContext,
  PluginCompletionItem,
  PluginProviderInfo,
} from '@/modules/plugins/tool-renderers/loadToolRendererModule';

const PLUGIN_COMPLETION_TIMEOUT_MS = 2_000;

const PROVIDERS: Array<{ id: LLMProvider; label: string }> = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'opencode', label: 'OpenCode' },
];

const providerModelCache = new Map<string, Promise<ProviderModelsDefinition | null>>();

async function loadProviderModels(provider: string): Promise<ProviderModelsDefinition | null> {
  let pending = providerModelCache.get(provider);
  if (!pending) {
    pending = (async () => {
      try {
        const response = await api.providers.models(provider);
        if (!response.ok) return null;
        const body = await response.json() as { success?: boolean; data?: { models?: ProviderModelsDefinition } };
        return body.success ? body.data?.models ?? null : null;
      } catch {
        return null;
      }
    })();
    providerModelCache.set(provider, pending);
    setTimeout(() => providerModelCache.delete(provider), 30_000);
  }
  return pending;
}

const isCompletionItem = (item: unknown): item is PluginCompletionItem => {
  if (!item || typeof item !== 'object') return false;
  const value = item as Partial<PluginCompletionItem>;
  return typeof value.id === 'string' && value.id.length > 0
    && typeof value.label === 'string' && value.label.length > 0
    && typeof value.insertText === 'string'
    && (value.description === undefined || typeof value.description === 'string')
    && (value.detail === undefined || typeof value.detail === 'string')
    && (value.group === undefined || typeof value.group === 'string')
    && (value.providerIcon === undefined || typeof value.providerIcon === 'string')
    && (value.keepOpen === undefined || typeof value.keepOpen === 'boolean');
};

type FetchPluginCompletionsArgs = {
  plugins: Plugin[];
  context: PluginCompletionContext;
  providerModelCatalog?: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  timeoutMs?: number;
};

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          onTimeout();
          resolve(fallback);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Used by chat's completion hook to call every matching plugin while isolating module, timeout, and provider failures. */
export async function fetchPluginCompletions({
  plugins,
  context,
  providerModelCatalog = {},
  timeoutMs = PLUGIN_COMPLETION_TIMEOUT_MS,
}: FetchPluginCompletionsArgs): Promise<PluginCompletionItem[]> {
  const results = await Promise.all(plugins.map((plugin) => {
    const request = (async () => {
      try {
        const mod = await loadToolRendererModule(plugin.name, plugin.entry);
        if (typeof mod.getInputCompletions !== 'function') return [];
        const items = await mod.getInputCompletions(context, {
          async rpc(method, path, body) {
            const response = await api.plugins.rpc(plugin.name, method, path, body);
            if (!response.ok) throw new Error(`RPC error ${response.status}`);
            return response.json();
          },
          async listProviders(): Promise<PluginProviderInfo[]> {
            return Promise.all(PROVIDERS.map(async ({ id, label }) => {
              const catalog = providerModelCatalog[id] ?? await loadProviderModels(id);
              return {
                id,
                label,
                // Model catalogs (such as Cursor's predefined list) can load even when the CLI is absent,
                // so omit `available` here rather than inferring installation from catalog presence.
                models: catalog?.OPTIONS.map(option => ({ value: option.value, label: option.label })) ?? [],
              };
            }));
          },
        });
        return Array.isArray(items)
          ? items.filter(isCompletionItem).map(item => ({ pluginName: plugin.name, item }))
          : [];
      } catch (error) {
        console.error(`[Plugin:${plugin.name}] getInputCompletions failed:`, error);
        return [];
      }
    })();

    return withTimeout(
      request,
      timeoutMs,
      [],
      () => console.warn(`[Plugin:${plugin.name}] getInputCompletions timed out after ${timeoutMs}ms`),
    );
  }));

  const seen = new Set<string>();
  return results.flat().flatMap(({ pluginName, item }) => {
    const key = `${pluginName}:${item.id}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [item];
  });
}
