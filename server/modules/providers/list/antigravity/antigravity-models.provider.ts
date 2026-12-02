import type {
  IProviderModels,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderModelOption,
} from '@/shared/index.js';
import {
  buildDefaultProviderCurrentActiveModel,
  resolveConfiguredCliExecutable,
  runProviderCliCommand,
} from '@/shared/index.js';

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SUFFIX = /^(.*)-(low|medium|high|xhigh|max)$/;

/**
 * AGY lists one id per reasoning level (`gemini-4-hydrogen-high`, `-low`, ...).
 * Siblings collapse into one option whose effort menu picks the level, so the
 * model menu and the effort menu can't disagree. The first listed sibling is
 * the default level.
 */
function withReasoningEffort(options: ProviderModelOption[]): ProviderModelOption[] {
  const result: ProviderModelOption[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    const match = EFFORT_SUFFIX.exec(option.value);
    const siblings = match ? options.filter((other) => EFFORT_SUFFIX.exec(other.value)?.[1] === match[1]) : [];
    if (!match || siblings.length < 2) {
      result.push(option);
      continue;
    }
    if (seen.has(match[1])) continue;
    seen.add(match[1]);
    const present = new Set(siblings.map((other) => EFFORT_SUFFIX.exec(other.value)![2]));
    result.push({
      ...option,
      value: match[1],
      label: option.label.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '') || match[1],
      effort: { default: match[2], values: EFFORT_LEVELS.filter((level) => present.has(level)).map((value) => ({ value })) },
    });
  }
  return result;
}

/**
 * Turns a model and a chosen effort into the single id AGY accepts. AGY rejects
 * `--model x-high --effort low`, so a grouped model goes out as `<base>-<level>`.
 * Ids saved before grouping (`x-high`) still resolve to their group. Fixed
 * models ignore the effort.
 */
export function resolveAntigravityModelId(
  catalog: ProviderModelsDefinition,
  model: string,
  effort: string,
): string {
  const match = EFFORT_SUFFIX.exec(model);
  const option = catalog.OPTIONS.find((candidate) => candidate.value === model)
    ?? (match ? catalog.OPTIONS.find((candidate) => candidate.value === match[1] && candidate.effort) : undefined);
  if (!option?.effort) return model;
  if (!option.effort.values.some((value) => value.value === effort)) {
    throw new Error(`Unsupported Antigravity effort: ${effort}`);
  }
  return `${option.value}-${effort}`;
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
