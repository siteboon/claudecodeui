import fsSync from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import {
  getKiloDataDir,
  listConfiguredProviders,
  readKiloConfigs,
} from '@/modules/providers/list/kilo/kilo-config.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  getKiloDatabasePath,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/**
 * Curated Kilo catalog shipped as immutable CloudCLI defaults.
 *
 * Kilo routes by `<providerID>/<modelID>`, so every entry carries the id of
 * Kilo's built-in gateway, the one provider `GET /provider` reports connected
 * on an install with no other API keys. The ids, labels and effort levels
 * mirror the gateway's own catalog as Kilo 7.10.0 serves it: the five
 * `kilo-auto` routing tiers first (the gateway's default is
 * `kilo/kilo-auto/free`), then the flagship families of the vendors the
 * gateway resells. The catalog holds hundreds more; this list is only the
 * fallback for installs whose models cache cannot be read.
 */
export const KILO_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'kilo/kilo-auto/free', label: 'Kilo Auto Free', description: 'Kilo Gateway · Free' },
    { value: 'kilo/kilo-auto/small', label: 'Kilo Auto Small', description: 'Kilo Gateway' },
    { value: 'kilo/kilo-auto/efficient', label: 'Kilo Auto Efficient', description: 'Kilo Gateway' },
    { value: 'kilo/kilo-auto/balanced', label: 'Kilo Auto Balanced', description: 'Kilo Gateway' },
    { value: 'kilo/kilo-auto/frontier', label: 'Kilo Auto Frontier', description: 'Kilo Gateway' },

    { value: 'kilo/anthropic/claude-opus-5.6', label: 'Claude Opus 5.6', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-opus-5', label: 'Claude Opus 5', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-opus-4.8', label: 'Claude Opus 4.8', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-opus-4.7', label: 'Claude Opus 4.7', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-opus-4.6', label: 'Claude Opus 4.6', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-opus-4.5', label: 'Claude Opus 4.5 (latest)', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/anthropic/claude-sonnet-5.6', label: 'Claude Sonnet 5.6', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-sonnet-5.5', label: 'Claude Sonnet 5.5', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-sonnet-5', label: 'Claude Sonnet 5', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-sonnet-4.6', label: 'Claude Sonnet 4.6', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-sonnet-4.5', label: 'Claude Sonnet 4.5 (latest)', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/anthropic/claude-haiku-5.5', label: 'Claude Haiku 5.5', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-haiku-4.5', label: 'Claude Haiku 4.5 (latest)', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/anthropic/claude-fable-5.2', label: 'Claude Fable 5.2', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/anthropic/claude-fable-5.1', label: 'Claude Fable 5.1', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },

    { value: 'kilo/openai/gpt-6.3-astra', label: 'GPT-6.3 Astra', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-6.2-sol', label: 'GPT-6.2 Sol', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-6.1-terra', label: 'GPT-6.1 Terra', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-6-sol', label: 'GPT-6 Sol', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-6-luna', label: 'GPT-6 Luna', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-5.6-terra', label: 'GPT-5.6 Terra', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-5.6-sol', label: 'GPT-5.6 Sol', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-5.6-luna', label: 'GPT-5.6 Luna', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/openai/gpt-5.5', label: 'GPT-5.5', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.5-pro', label: 'GPT-5.5 Pro', description: 'Kilo Gateway', effort: { values: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.4', label: 'GPT-5.4', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.4-pro', label: 'GPT-5.4 Pro', description: 'Kilo Gateway', effort: { values: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.4-mini', label: 'GPT-5.4 mini', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.4-nano', label: 'GPT-5.4 nano', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.3-codex', label: 'GPT-5.3 Codex', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.1-codex-max', label: 'GPT-5.1 Codex Max', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/openai/gpt-5.1', label: 'GPT-5.1', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/openai/gpt-5', label: 'GPT-5', description: 'Kilo Gateway', effort: { values: [{ value: 'minimal' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/openai/gpt-5-nano', label: 'GPT-5 Nano', description: 'Kilo Gateway', effort: { values: [{ value: 'minimal' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }] } },

    { value: 'kilo/google/gemini-4-neon', label: 'Gemini 4 Neon', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/google/gemini-4-carbon', label: 'Gemini 4 Carbon', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/google/gemini-4-argon', label: 'Gemini 4 Argon', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/google/gemini-3.8-flash', label: 'Gemini 3.8 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/google/gemini-3.6-flash', label: 'Gemini 3.6 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'minimal' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/google/gemini-3.5-flash', label: 'Gemini 3.5 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'minimal' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/google/gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', description: 'Kilo Gateway', effort: { values: [{ value: 'minimal' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/google/gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] } },
    { value: 'kilo/google/gemini-3-flash', label: 'Gemini 3 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'minimal' }, { value: 'low' }, { value: 'medium' }, { value: 'high' }] } },

    { value: 'kilo/x-ai/grok-4.5', label: 'Grok 4.5', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] } },

    { value: 'kilo/deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/deepseek/deepseek-v4-flash', label: 'DeepSeek V4 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/deepseek/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/deepseek/deepseek-v3.2', label: 'DeepSeek V3.2', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },

    { value: 'kilo/z-ai/glm-5.4', label: 'GLM 5.4', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/z-ai/glm-5.3', label: 'GLM 5.3', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/z-ai/glm-5.3-flash', label: 'GLM 5.3 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/z-ai/glm-5.2', label: 'GLM 5.2', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/z-ai/glm-5.1', label: 'GLM 5.1', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },

    { value: 'kilo/moonshotai/kimi-k3.1-pro', label: 'Kimi K3.1 Pro', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/moonshotai/kimi-k3', label: 'Kimi K3', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'high' }, { value: 'max' }] } },
    { value: 'kilo/moonshotai/kimi-k2.7-code', label: 'Kimi K2.7 Code', description: 'Kilo Gateway', effort: { values: [{ value: 'high' }] } },
    { value: 'kilo/moonshotai/kimi-k2.6', label: 'Kimi K2.6', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/moonshotai/kimi-k2.5', label: 'Kimi K2.5', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },

    { value: 'kilo/qwen/qwen4-max', label: 'Qwen4 Max', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'high' }, { value: 'xhigh' }] } },
    { value: 'kilo/qwen/qwen3.8-max', label: 'Qwen3.8 Max', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'low' }, { value: 'medium' }, { value: 'xhigh' }] } },
    { value: 'kilo/qwen/qwen3.8-flash', label: 'Qwen3.8 Flash', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/qwen/qwen3.7-max', label: 'Qwen3.7 Max', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/qwen/qwen3.7-plus', label: 'Qwen3.7 Plus', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/qwen/qwen3.6-plus', label: 'Qwen3.6 Plus', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },

    { value: 'kilo/minimax/minimax-m4', label: 'MiniMax M4', description: 'Kilo Gateway', effort: { values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }] } },
    { value: 'kilo/minimax/minimax-m3', label: 'MiniMax M3', description: 'Kilo Gateway', effort: { values: [{ value: 'none' }, { value: 'high' }] } },
    { value: 'kilo/minimax/minimax-m2.7', label: 'MiniMax M2.7', description: 'Kilo Gateway', effort: { values: [{ value: 'high' }] } },
  ],
  DEFAULT: 'kilo/kilo-auto/free',
};

/** Provider API keys Kilo reads straight from the environment; each maps to the provider id it authenticates. */
const KILO_ENV_PROVIDER_IDS: Record<string, string> = {
  KILO_API_KEY: 'kilo',
  ANTHROPIC_API_KEY: 'anthropic',
  OPENAI_API_KEY: 'openai',
  GOOGLE_API_KEY: 'google',
  // Kilo's CLI documents these too (the auth provider counts them), and a
  // missing entry here would filter that provider's cached models out.
  GROQ_API_KEY: 'groq',
  OPENROUTER_API_KEY: 'openrouter',
};

/** How long a models-cache listing is served before it is read again. */
const KILO_MODELS_CACHE_TTL_MS = 5 * 60_000;
/**
 * Empty listings (cache missing, unreadable or not written yet) are retried
 * sooner, so a transient failure does not pin the static fallback, or the
 * previous listing a failed refresh keeps in place.
 */
const KILO_MODELS_EMPTY_CACHE_TTL_MS = 30_000;
const KILO_MODEL_REFERENCE_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._/:+-]*$/i;

/**
 * One model of the listing this adapter builds from Kilo's models cache: the
 * picker row without the row ids and flags the model-management actions add.
 * Used by [[KiloProviderModels]] and injected into it by tests.
 */
export type KiloListModel = Pick<ProviderModelOption, 'value' | 'label' | 'description' | 'effort'>;

/** Kilo's cache directory, under `XDG_CACHE_HOME` or `~/.cache`. */
const getKiloCacheDir = (): string =>
  readOptionalString(process.env.XDG_CACHE_HOME) ?? path.join(os.homedir(), '.cache');

/** Path of the models cache Kilo refreshes whenever it runs (verified live: `~/.cache/kilo/models.json`). */
const getKiloModelsCachePath = (): string => path.join(getKiloCacheDir(), 'kilo', 'models.json');

/** One model definition inside the cache, as far as this adapter reads it. */
type KiloCacheModel = {
  name?: unknown;
  reasoning_options?: unknown;
};

/** One provider entry inside the cache. */
type KiloCacheProvider = {
  name?: unknown;
  models?: unknown;
};

/**
 * Whether a cache model carries effort levels: its `reasoning_options` list
 * Kilo's own variant metadata, whose `effort` entries name the levels the
 * gateway accepts for the model (e.g. `none`, `low`, `high`, `max`).
 */
const readCacheModelEffort = (model: KiloCacheModel): KiloListModel['effort'] | undefined => {
  if (!Array.isArray(model.reasoning_options)) {
    return undefined;
  }

  const values = model.reasoning_options
    .filter((option): option is { values: unknown } => readObjectRecord(option)?.type === 'effort')
    .flatMap((option) => (Array.isArray(option.values) ? option.values : []))
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .map((value) => ({ value }));
  return values.length > 0 ? { values } : undefined;
};

/**
 * Reads model rows out of the local Kilo models cache without running Kilo.
 *
 * Model availability can differ by account and changes independently of
 * CloudCLI releases, so the cache Kilo itself refreshes is the source of
 * truth (Kilo writes it on every run; OpenCode's adapter spawns a CLI for the
 * same reason, but a Kilo install carries no such listing command). Only
 * standalone, fully-qualified `<providerID>/<modelID>` lines built from the
 * cache's own ids are accepted: the file is treated as untrusted data.
 */
const readKiloCacheModelList = async (): Promise<KiloListModel[]> => {
  let catalog: Record<string, unknown> | null;
  try {
    catalog = readObjectRecord(JSON.parse(await readFile(getKiloModelsCachePath(), 'utf8')) as unknown);
  } catch {
    // No cache yet (Kilo never ran, or KILO_DISABLE_MODELS_FETCH kept it
    // unwritten), or a half-written one: the curated catalog stands in, and
    // the short retry schedule reads the file again soon.
    return [];
  }

  if (!catalog) {
    return [];
  }

  const list: KiloListModel[] = [];
  for (const [providerId, providerEntry] of Object.entries(catalog)) {
    const provider = readObjectRecord(providerEntry) as KiloCacheProvider | null;
    const models = readObjectRecord(provider?.models);
    if (!models) {
      continue;
    }

    const providerName = readOptionalString(provider?.name) ?? providerId;
    for (const [modelId, modelEntry] of Object.entries(models)) {
      const value = `${providerId}/${modelId}`;
      if (!KILO_MODEL_REFERENCE_PATTERN.test(value)) {
        continue;
      }

      const model = readObjectRecord(modelEntry) as KiloCacheModel | null;
      list.push({
        value,
        label: readOptionalString(model?.name) ?? modelId,
        description: providerName,
        effort: model ? readCacheModelEffort(model) : undefined,
      });
    }
  }

  return list;
};

const readKiloJsonFile = async (filePath: string): Promise<Record<string, unknown> | null> => {
  try {
    return readObjectRecord(JSON.parse(await readFile(filePath, 'utf8')));
  } catch {
    // The auth store is plain JSON written by Kilo itself; a missing or
    // unreadable one simply contributes nothing. Config files are JSONC and
    // go through the shared config reader instead.
    return null;
  }
};

/**
 * Lists the upstream providers this Kilo install can actually route to.
 *
 * Kilo resolves `<providerID>/<modelID>` against the providers the user has
 * connected, and rejects anything else outright. The models cache holds the
 * catalog of every provider Kilo could ever address, so the listing read from
 * it has to be narrowed to this machine's providers before it reaches the
 * model picker.
 *
 * The built-in Kilo Gateway is always connected: Kilo reports `connected:
 * ["kilo"]` on an install whose auth store is empty, because the gateway
 * serves its free tier without a key, so its models are listed everywhere.
 *
 * Custom config passed through `KILO_CONFIG` (a file path) or
 * `KILO_CONFIG_CONTENT` (inline JSONC) is read too, so providers declared
 * there are not filtered out of the listing. Providers count whether they
 * are declared under v1's `provider` or v2's `providers`, with or without a key,
 * except that a v2 entry never starts a filter on its own (see below).
 */
const readConnectedKiloProviderIds = async (): Promise<Set<string>> => {
  const providerIds = new Set<string>(['kilo']);

  const auth = await readKiloJsonFile(path.join(getKiloDataDir(), 'auth.json'));
  for (const [providerId, credential] of Object.entries(auth ?? {})) {
    if (readObjectRecord(credential)) {
      providerIds.add(providerId);
    }
  }

  const configuredProviders = listConfiguredProviders(await readKiloConfigs());
  for (const { id, section } of configuredProviders) {
    if (section === 'provider') {
      providerIds.add(id);
    }
  }

  for (const [envKey, providerId] of Object.entries(KILO_ENV_PROVIDER_IDS)) {
    if (readOptionalString(process.env[envKey])) {
      providerIds.add(providerId);
    }
  }

  // v2 keeps its config logins in its own section, which never starts a
  // filter on its own: alone it would hide the models of every provider
  // logged in through v2. It joins a filter something else started.
  for (const { id, section } of configuredProviders) {
    if (section === 'providers') {
      providerIds.add(id);
    }
  }

  // `kilo auth login` stores provider credentials in kilo.db's `credential`
  // table, where neither auth.json nor the config files show them. A row
  // there means Kilo can route that integration's models.
  for (const integrationId of databaseConnectedProviderIds()) {
    providerIds.add(integrationId);
  }

  return providerIds;
};

/**
 * Integration ids holding a stored credential in kilo.db's `credential`
 * table — written by `kilo auth login` for the gateway and BYOK providers,
 * and invisible to the auth-store, environment, and config checks.
 *
 * Read-only access; any failure (missing or moved database, schema change)
 * contributes nothing rather than failing the model listing.
 */
const databaseConnectedProviderIds = (): string[] => {
  const dbPath = getKiloDatabasePath();
  if (!fsSync.existsSync(dbPath)) {
    return [];
  }

  let database: Database.Database | null = null;
  try {
    database = new Database(dbPath, { readonly: true, fileMustExist: true });
    return (
      database
        .prepare('SELECT DISTINCT integration_id FROM credential')
        .all() as Array<{ integration_id: string }>
    )
      .map((row) => row.integration_id)
      .filter((integrationId): integrationId is string => Boolean(integrationId));
  } catch {
    return [];
  } finally {
    database?.close();
  }
};

/**
 * Narrows the curated catalog to providers Kilo can route to.
 *
 * Every curated entry rides the built-in gateway, which is always connected,
 * so the catalog survives as a whole wherever it is reached; the guard keeps
 * a future non-gateway entry from outliving a provider the user never
 * connected, and the default from pointing at a model Kilo refuses to run.
 */
const filterKiloModelsByProvider = (
  definition: ProviderModelsDefinition,
  connectedProviderIds: Set<string>,
): ProviderModelsDefinition => {
  const options = definition.OPTIONS.filter(
    (option) => connectedProviderIds.has(option.value.split('/')[0]),
  );
  return {
    OPTIONS: options,
    DEFAULT: options.some((option) => option.value === definition.DEFAULT)
      ? definition.DEFAULT
      : options[0]?.value ?? '',
  };
};

/** Curated options by model id, so listed models keep their labels and effort levels. */
const KILO_PREDEFINED_OPTIONS_BY_VALUE = new Map(
  KILO_PREDEFINED_MODELS.OPTIONS.map((option) => [option.value, option]),
);

/**
 * Builds the picker listing from the models cache, narrowed to the providers
 * this install can route to.
 *
 * Curated models come first, in the curated order, so the tiers and flagship
 * families stay at the top of a listing that otherwise follows the cache's
 * own order; the cache's long tail follows. The default is the gateway's own
 * (`kilo/kilo-auto/free`, what Kilo's resolved config reports) whenever the
 * listing holds it, not merely the first row.
 */
const createDiscoveredKiloModels = (
  listedModels: KiloListModel[],
  connectedProviderIds: Set<string>,
): ProviderModelsDefinition | null => {
  const connected = listedModels.filter(
    (model) => connectedProviderIds.has(model.value.split('/')[0]),
  );
  const connectedByValue = new Map(connected.map((model) => [model.value, model]));

  const options: KiloListModel[] = [];
  const seenValues = new Set<string>();
  for (const predefined of KILO_PREDEFINED_MODELS.OPTIONS) {
    const listed = connectedByValue.get(predefined.value);
    if (!listed) {
      continue;
    }

    // Curated metadata wins when the cache carries none of its own, so a
    // known model never loses its label or effort levels.
    options.push({
      value: listed.value,
      label: listed.label || predefined.label,
      description: listed.description || predefined.description,
      effort: listed.effort ?? predefined.effort,
    });
    seenValues.add(predefined.value);
  }
  for (const listed of connected) {
    if (seenValues.has(listed.value)) {
      continue;
    }

    seenValues.add(listed.value);
    options.push(listed);
  }

  if (options.length === 0) {
    return null;
  }

  const defaultValue = KILO_PREDEFINED_MODELS.DEFAULT;
  return {
    OPTIONS: options,
    DEFAULT: options.some((option) => option.value === defaultValue)
      ? defaultValue
      : options[0].value,
  };
};

const parseKiloSessionModelValue = (rawModel: unknown): string | null => {
  if (typeof rawModel === 'string') {
    const trimmed = rawModel.trim();
    if (!trimmed) {
      return null;
    }

    try {
      return parseKiloSessionModelValue(JSON.parse(trimmed));
    } catch {
      return trimmed;
    }
  }

  const record = readObjectRecord(rawModel);
  if (!record) {
    return null;
  }

  const modelId = readOptionalString(record.id)
    ?? readOptionalString(record.model)
    ?? readOptionalString(record.name)
    ?? readOptionalString(record.value);
  if (!modelId) {
    return null;
  }

  // Kilo persists the provider and model id in separate fields of the
  // session row (for example {"id":"kilo-auto/free","providerID":"kilo"}),
  // and its CLI's `--model` flag only accepts the composed
  // `<providerID>/<modelID>` form. Compose it here so a resumed session
  // resolves the same model instead of failing with an unknown-model error.
  const providerId = readOptionalString(record.providerID)
    ?? readOptionalString(record.providerId);
  if (providerId && !modelId.startsWith(`${providerId}/`)) {
    return `${providerId}/${modelId}`;
  }

  return modelId;
};

/**
 * Kilo models facet: builds the model picker's catalog from Kilo's models
 * cache and reports the model a session last ran. Used by the Kilo provider
 * wrapper (`kilo.provider.ts`), through which the provider registry and the
 * runtime's effort validation read Kilo models.
 */
export class KiloProviderModels implements IProviderModels {
  /** Last models-cache listing and when it stops being fresh. */
  private cachedModelList: { models: KiloListModel[]; expiresAt: number } | null = null;

  /** In-flight cache read, shared so concurrent picker loads read the file once. */
  private pendingModelList: Promise<KiloListModel[]> | null = null;

  /** Used by the provider registry and focused adapter tests to read local Kilo models. */
  constructor(
    private readonly readModels: () => Promise<KiloListModel[]> = readKiloCacheModelList,
    private readonly now: () => number = Date.now,
  ) {}

  private refreshModelList(): Promise<KiloListModel[]> {
    this.pendingModelList ??= this.readModels()
      // The picker remains available when the cache cannot be read.
      .catch(() => [] as KiloListModel[])
      .then((listed) => {
        // A failed refresh keeps the last good listing, retried on the short
        // schedule, instead of putting the static catalog back in the picker.
        const models = listed.length > 0
          ? listed
          : this.cachedModelList?.models ?? [];
        const ttl = listed.length > 0
          ? KILO_MODELS_CACHE_TTL_MS
          : KILO_MODELS_EMPTY_CACHE_TTL_MS;
        this.cachedModelList = { models, expiresAt: this.now() + ttl };
        return models;
      })
      .finally(() => {
        this.pendingModelList = null;
      });
    return this.pendingModelList;
  }

  /**
   * Serves the cached listing, reading the models cache again in the
   * background once stale.
   *
   * Parsing the cache takes real time and every picker load asks for the
   * catalog, so only the first read after startup waits on the file.
   */
  private async readModelList(): Promise<KiloListModel[]> {
    if (!this.cachedModelList) {
      return this.refreshModelList();
    }
    if (this.now() >= this.cachedModelList.expiresAt) {
      void this.refreshModelList();
    }
    return this.cachedModelList.models;
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const [connectedProviderIds, listedModels] = await Promise.all([
      readConnectedKiloProviderIds(),
      this.readModelList(),
    ]);
    const discovered = createDiscoveredKiloModels(listedModels, connectedProviderIds);
    if (discovered) {
      return discovered;
    }

    // Discovery can fail when the cache is missing (Kilo never ran on this
    // machine, or KILO_DISABLE_MODELS_FETCH kept it unwritten). Keep known
    // static options only for connected providers; an unknown provider gets
    // an empty picker instead of a misleading foreign-provider catalog.
    return filterKiloModelsByProvider(KILO_PREDEFINED_MODELS, connectedProviderIds);
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    // Kilo's `session` table is keyed by its own session id, so the stable
    // app id has to be translated first; sessions discovered on disk store the
    // provider id in both columns and resolve to themselves.
    const providerSessionId = sessionsDb.getSessionById(sessionId)?.provider_session_id ?? sessionId;

    try {
      const dbPath = getKiloDatabasePath();
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });

      try {
        const row = db.prepare(`
          SELECT
            s.id AS sessionId,
            s.model AS model,
            s.agent AS agent,
            s.directory AS directory,
            s.time_updated AS timeUpdated,
            s.time_created AS timeCreated
          FROM session s
          WHERE s.id = ?
          ORDER BY COALESCE(s.time_updated, s.time_created, 0) DESC
          LIMIT 1
        `).get(providerSessionId) as {
          sessionId?: string;
          model?: unknown;
          agent?: string | null;
          directory?: string | null;
          timeUpdated?: number | null;
          timeCreated?: number | null;
        } | undefined;

        const model = parseKiloSessionModelValue(row?.model);
        if (model) {
          return {
            model,
          };
        }
      } finally {
        db.close();
      }
    } catch {
      // Fall through to the curated default when Kilo session lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
