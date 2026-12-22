import type { ProviderModelsDefinition } from '@/shared/types.js';

export type AcpModelCache = {
  get(): ProviderModelsDefinition;
  update(values: Array<{ value: string; label: string }>, selected?: string): void;
};

/**
 * ACP agents report their models only from `session/new`, so each ACP provider
 * keeps the last list it saw, starting from a built-in default.
 */
export function createAcpModelCache(initial: ProviderModelsDefinition): AcpModelCache {
  let models = initial;
  return {
    get: () => models,
    update(values, selected) {
      if (values.length === 0) return;
      models = {
        OPTIONS: values,
        DEFAULT: selected && values.some((entry) => entry.value === selected) ? selected : values[0]!.value,
      };
    },
  };
}
