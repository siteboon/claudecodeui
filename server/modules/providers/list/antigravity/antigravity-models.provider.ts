import type {
  IProviderModels,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderModelOption,
} from '@/shared/index.js';
import {
  buildDefaultProviderCurrentActiveModel,
  resolveConfiguredCliExecutable,
  parseAntigravityModelVariant,
  runProviderCliCommand,
} from '@/shared/index.js';

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Lists a reasoning family once and retains the exact ID for each available level. */
function withReasoningEffort(options: ProviderModelOption[]): ProviderModelOption[] {
  const byId = new Map(options.map((option) => [option.value, option]));
  const families = new Map<string, Map<string, ProviderModelOption>>();
  for (const option of byId.values()) {
    const variant = parseAntigravityModelVariant(option.value);
    if (!variant) continue;
    const { family, level } = variant;
    const members = families.get(family) ?? new Map<string, ProviderModelOption>();
    members.set(level, option);
    families.set(family, members);
  }

  const visible = new Map<string, ProviderModelOption>();
  for (const option of byId.values()) {
    const variant = parseAntigravityModelVariant(option.value);
    const family = variant?.family ?? option.value;
    const members = families.get(family);
    const baseOption = byId.get(family);
    if (!members || (members.size < 2 && !baseOption)) {
      visible.set(option.value, option);
      continue;
    }
    if (visible.has(family)) continue;

    const [defaultLevel, defaultOption] = members.entries().next().value!;
    const label = defaultOption.label === defaultOption.value
      ? family
      : defaultOption.label.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '');
    visible.set(family, {
      ...defaultOption,
      ...baseOption,
      value: family,
      label: baseOption?.label || label || family,
      effort: {
        default: defaultLevel,
        values: EFFORT_LEVELS.flatMap((value) => {
          const member = members.get(value);
          return member ? [{ value, modelId: member.value }] : [];
        }),
      },
    });
  }
  return [...visible.values()];
}

/** Used by the Antigravity runtime and its tests to translate a selection to CLI flags. */
export function resolveAntigravityModelArgs(
  catalog: ProviderModelsDefinition,
  model: string | undefined,
  effort: string,
  allowUnavailableEffort = false,
): string[] {
  const option = catalog.OPTIONS.find((candidate) => candidate.value === model)
    ?? catalog.OPTIONS.find((candidate) => model && candidate.effort?.values.some((level) => level.modelId === model));
  if (effort === 'default') {
    const family = option?.value ?? model;
    return family ? ['--model', family] : [];
  }

  const selectedLevel = option?.effort?.values.find((level) => level.value === effort);
  if (selectedLevel?.modelId) return ['--model', selectedLevel.modelId];
  if (selectedLevel && model) return ['--model', model, '--effort', effort];

  if ((!option || option.effort) && !allowUnavailableEffort) {
    throw new Error(`Unsupported Antigravity effort: ${effort}`);
  }
  return model ? ['--model', model] : [];
}

/** Used by AntigravityProviderModels and its tests when live discovery is unavailable; not an entitlement check. */
export const ANTIGRAVITY_FALLBACK_MODELS: ProviderModelsDefinition = {
  OPTIONS: withReasoningEffort([
    {
      value: 'gemini-3.8-flash-medium',
      label: 'Gemini 3.8 Flash (Medium)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.8-flash-high',
      label: 'Gemini 3.8 Flash (High)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.8-flash-low',
      label: 'Gemini 3.8 Flash (Low)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.7-flash-high',
      label: 'Gemini 3.7 Flash (High)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.7-flash-medium',
      label: 'Gemini 3.7 Flash (Medium)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.7-flash-low',
      label: 'Gemini 3.7 Flash (Low)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.6-flash-high',
      label: 'Gemini 3.6 Flash (High)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.6-flash-medium',
      label: 'Gemini 3.6 Flash (Medium)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.6-flash-low',
      label: 'Gemini 3.6 Flash (Low)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.1-pro-high',
      label: 'Gemini 3.1 Pro (High)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gemini-3.1-pro-low',
      label: 'Gemini 3.1 Pro (Low)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'claude-sonnet-4-6',
      label: 'Claude Sonnet 4.6 (Thinking)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'claude-opus-4-6-thinking',
      label: 'Claude Opus 4.6 (Thinking)',
      description: 'Antigravity CLI model',
    },
    {
      value: 'gpt-oss-120b-medium',
      label: 'GPT-OSS 120B (Medium)',
      description: 'Antigravity CLI model',
    },
  ]),
  DEFAULT: 'gemini-3.8-flash',
};

const MODELS_TIMEOUT_MS = 20_000;

/** Auth and model adapters share discovered rows without applying a fallback. */
export const parseAntigravityModelRows = (stdout: string): ProviderModelOption[] => stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    // Native IDs are lowercase tokens; diagnostics/headings are not models.
    .filter((line) => /^[a-z0-9][a-z0-9._:/-]*(?:\s|$)/.test(line)
      && !/^(?:(?:warning|notice|error|info|account)(?::|\s)|available models(?:\s|:))/i.test(line))
    .map((line) => {
      const [modelId, ...displayWords] = line.split(/\s+/);
      const displayName = displayWords.join(' ');
      return {
        value: modelId,
        label: displayName?.trim() || modelId,
        description: 'Antigravity CLI model',
      };
    });

/** Providers model catalog retains account rows, applying fallback only when discovery is empty. */
export const parseAntigravityModelsStdout = (stdout: string): ProviderModelsDefinition => {
  const models = parseAntigravityModelRows(stdout);
  if (models.length === 0) {
    return ANTIGRAVITY_FALLBACK_MODELS;
  }

  const options = withReasoningEffort(models);
  return {
    OPTIONS: options,
    DEFAULT: options[0].value,
  };
};

/** Used by AntigravityProvider to query the current account's native model catalog. */
export class AntigravityProviderModels implements IProviderModels {
  /** Queries `agy models`, falling back to a stable catalog on probe failures. */
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const result = await runProviderCliCommand(
      resolveConfiguredCliExecutable(process.env.AGY_CLI_PATH, 'agy'),
      ['models'],
      {
        timeoutMs: MODELS_TIMEOUT_MS,
      },
    );

    if (result.error || result.exitCode !== 0) {
      return ANTIGRAVITY_FALLBACK_MODELS;
    }

    return parseAntigravityModelsStdout(result.stdout || '');
  }

  /** Resolves the default active model from the current AGY catalog. */
  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
