import { readFile } from 'node:fs/promises';
import os from 'node:os';

import { query, type ModelInfo, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import { sessionsDb } from '@/modules/database/index.js';
import { ClaudeProviderAuth } from '@/modules/providers/list/claude/claude-auth.provider.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import { CachedModelListing } from '@/modules/providers/shared/models/cached-model-listing.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  BedrockFoundationModel,
  BedrockInferenceProfile,
  BedrockTarget,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  formatBedrockGeography,
  isPlaceholderProviderModel,
  stripAnsiSequences,
} from '@/shared/utils.js';

/**
 * Ultracode is not one of the SDK's reasoning-effort levels. Selecting it runs the turn at
 * `xhigh` effort with standing dynamic-workflow orchestration, which the Claude runtime
 * translates into the session-scoped `ultracode` setting. It is therefore only offered on
 * models this catalog already marks as xhigh-capable.
 */
export const CLAUDE_ULTRACODE_EFFORT = 'ultracode';

const ULTRACODE_EFFORT_OPTION = {
  value: CLAUDE_ULTRACODE_EFFORT,
  description: 'Highest effort plus standing workflow orchestration.',
};

const EFFORT_LEVELS_WITH_XHIGH = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
// Opus 4.6 and Sonnet 4.6 predate the xhigh level; Claude Code rejects it for them.
const EFFORT_LEVELS_WITHOUT_XHIGH = ['low', 'medium', 'high', 'max'] as const;

/**
 * Builds the effort control for one pinned model version. The levels and default mirror the
 * ones Claude Code's own model picker declares for that version, so an unchanged control sends
 * the effort Claude Code would have used anyway. Ultracode is appended when asked for: Claude
 * Code honours it only on xhigh-capable models. Arrays are built per call so options never
 * share them.
 */
const buildPinnedModelEffort = (
  defaultEffort: string,
  levels: readonly string[],
  { ultracode }: { ultracode: boolean },
): NonNullable<ProviderModelOption['effort']> => ({
  default: defaultEffort,
  values: [
    ...levels.map((value) => ({ value })),
    ...(ultracode ? [ULTRACODE_EFFORT_OPTION] : []),
  ],
});

/**
 * Exact model versions, listed after the aliases above. An alias such as `opus` follows
 * whichever release is newest; these stay on one release, which is what a user picks them for.
 * The set matches the versions Claude Code's own model picker offers.
 */
const CLAUDE_PINNED_MODEL_OPTIONS: ProviderModelOption[] = [
  {
    value: 'claude-fable-5-2',
    label: 'Fable 5.2',
    description: 'Pinned to Fable 5.2, the current Fable release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-fable-5-1',
    label: 'Fable 5.1',
    description: 'Pinned to Fable 5.1.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-fable-5',
    label: 'Fable 5',
    description: 'Pinned to Fable 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5-6',
    label: 'Opus 5.6',
    description: 'Pinned to Opus 5.6, the current Opus release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5-5',
    label: 'Opus 5.5',
    description: 'Pinned to Opus 5.5.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-5',
    label: 'Opus 5',
    description: 'Pinned to Opus 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-8',
    label: 'Opus 4.8',
    description: 'Pinned to Opus 4.8.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-7',
    label: 'Opus 4.7',
    description: 'Pinned to Opus 4.7.',
    effort: buildPinnedModelEffort('xhigh', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-opus-4-6',
    label: 'Opus 4.6',
    description: 'Pinned to Opus 4.6.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITHOUT_XHIGH, { ultracode: false }),
  },
  {
    value: 'claude-sonnet-5-6',
    label: 'Sonnet 5.6',
    description: 'Pinned to Sonnet 5.6, the current Sonnet release.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-5-5',
    label: 'Sonnet 5.5',
    description: 'Pinned to Sonnet 5.5.',
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-5',
    label: 'Sonnet 5',
    description: 'Pinned to Sonnet 5.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITH_XHIGH, { ultracode: true }),
  },
  {
    value: 'claude-sonnet-4-6',
    label: 'Sonnet 4.6',
    description: 'Pinned to Sonnet 4.6.',
    effort: buildPinnedModelEffort('high', EFFORT_LEVELS_WITHOUT_XHIGH, { ultracode: false }),
  },
  {
    value: 'claude-haiku-5-5',
    label: 'Haiku 5.5',
    description: 'Pinned to Haiku 5.5, the current Haiku release.',
    // Ultracode is left out for the same reason as on the `haiku` alias.
    effort: buildPinnedModelEffort('medium', EFFORT_LEVELS_WITH_XHIGH, { ultracode: false }),
  },
  {
    // Claude Code's picker sends the dated id for this release, so the catalog does too.
    value: 'claude-haiku-4-5-20251001',
    label: 'Haiku 4.5',
    description: 'Pinned to Haiku 4.5. Has no effort control.',
  },
];

export const CLAUDE_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'default',
      label: 'Default (recommended)',
      description: 'Use the recommended model for your Claude account and deployment.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'best',
      label: 'Best available',
      description: 'Use Fable when available, otherwise the latest Opus model.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'fable',
      label: 'Fable',
      description: 'Most capable Claude model for the hardest, longest-running tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet',
      label: 'Sonnet',
      description: 'Latest Sonnet model for everyday coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'sonnet[1m]',
      label: 'Sonnet (1M context)',
      description: 'Latest Sonnet model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus',
      label: 'Opus',
      description: 'Latest Opus model for complex reasoning and coding tasks.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'opus[1m]',
      label: 'Opus (1M context)',
      description: 'Latest Opus model with a 1M context window.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    {
      value: 'haiku',
      label: 'Haiku',
      description: 'Fast and efficient Claude model for simple tasks.',
      // `medium` is the level Claude Code already runs Haiku at when none is sent, so
      // sessions that predate this control keep the effort they have been running with.
      // Ultracode is left out: standing workflow orchestration is not what Haiku is for.
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'opusplan',
      label: 'Opus Plan',
      description: 'Use Opus while planning, then switch to Sonnet for execution.',
      effort: {
        default: 'high',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          ULTRACODE_EFFORT_OPTION,
        ],
      },
    },
    ...CLAUDE_PINNED_MODEL_OPTIONS,
  ],
  DEFAULT: 'default',
};

export const findClaudeModelOption = (model: string | undefined | null): ProviderModelOption | null => {
  const normalizedModel = typeof model === 'string' ? model.trim() : '';
  if (!normalizedModel) {
    return null;
  }

  return CLAUDE_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === normalizedModel) ?? null;
};
type ClaudeInitEvent = {
  sessionId?: string;
  session_id?: string;
  type?: string;
  subtype?: string;
  model?: string;
  message?: {
    content?: unknown;
    model?: string;
  };
};

/** Exported for tests. */
export const extractClaudeEventModel = (event: ClaudeInitEvent, sessionId: string): string | null => {
  const eventSessionId = event.sessionId ?? event.session_id;
  if (eventSessionId && eventSessionId !== sessionId) {
    return null;
  }

  const contentModel = extractClaudeModelFromMessageContent(event.message?.content);
  if (contentModel) {
    return contentModel;
  }

  const directModel = event.model?.trim();
  if (directModel && !isPlaceholderProviderModel(directModel)) {
    return directModel;
  }

  const messageModel = event.message?.model?.trim();
  return messageModel && !isPlaceholderProviderModel(messageModel) ? messageModel : null;
};

const extractTaggedContent = (content: string, tagName: string): string | null => {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
};

const extractClaudeModelFromTextContent = (content: string): string | null => {
  const localCommandStdout = extractTaggedContent(content, 'local-command-stdout');
  if (localCommandStdout !== null) {
    const cleanedStdout = stripAnsiSequences(localCommandStdout).replace(/\s+/g, ' ').trim();
    const changedModel = /(?:set|changed|switched)\s+model\s+to\s+(.+?)\.?$/i.exec(cleanedStdout);
    const stdoutModel = changedModel?.[1]?.trim();
    // A placeholder stdout hit must not shadow a real <model> tag further down.
    if (stdoutModel && !isPlaceholderProviderModel(stdoutModel)) {
      return stdoutModel;
    }
  }

  const modelTag = extractTaggedContent(content, 'model')?.trim();
  return modelTag && !isPlaceholderProviderModel(modelTag) ? modelTag : null;
};

const extractClaudeModelFromMessageContent = (content: unknown): string | null => {
  if (typeof content === 'string') {
    return extractClaudeModelFromTextContent(content);
  }

  if (!Array.isArray(content)) {
    return null;
  }

  for (const part of content) {
    if (!part || typeof part !== 'object' || !('text' in part) || typeof part.text !== 'string') {
      continue;
    }

    // extractClaudeModelFromTextContent rejects placeholders, so a placeholder
    // part yields null here and a later part can still supply the real model.
    const model = extractClaudeModelFromTextContent(part.text);
    if (model) {
      return model;
    }
  }

  return null;
};

const readClaudeSessionModelFromJsonl = async (
  sessionId: string,
  jsonlPath: string,
): Promise<ProviderCurrentActiveModel | null> => {
  const content = await readFile(jsonlPath, 'utf8');
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const event = JSON.parse(lines[index]) as ClaudeInitEvent;
      const model = extractClaudeEventModel(event, sessionId);
      if (model) {
        return { model };
      }
    } catch {
      // Skip malformed JSONL lines that can happen during concurrent writes.
    }
  }

  return null;
};

/**
 * Alias rows of the built-in catalog. Claude Code resolves each of them itself,
 * on Amazon Bedrock through the ids pinned in its settings
 * (`ANTHROPIC_DEFAULT_OPUS_MODEL` and its siblings). They stay listed there.
 */
const CLAUDE_ALIAS_MODEL_OPTIONS = CLAUDE_PREDEFINED_MODELS.OPTIONS.filter(
  (option) => !CLAUDE_PINNED_MODEL_OPTIONS.includes(option),
);

/**
 * The id the built-in catalog pins a release under, from Bedrock's foundation
 * model id: `anthropic.claude-opus-4-6-v1` gives `claude-opus-4-6`.
 */
const toClaudePinnedModelId = (foundationModelId: string): string => (
  foundationModelId.replace(/^anthropic\./, '').replace(/-v\d+(:\d+)?$/, '')
);

/**
 * Builds the exact-version rows of a Bedrock catalog: one per inference
 * profile whose foundation model Bedrock lists for Anthropic. That join drops
 * the other vendors' profiles and the profiles of retired models, which
 * Bedrock keeps listing. A row takes the effort control of the same release in
 * the built-in catalog, and has none when the built-in catalog lacks the release.
 *
 * Releases follow the built-in catalog's order. The rest come after, newest first.
 */
const buildClaudeBedrockModelOptions = (
  profiles: BedrockInferenceProfile[],
  models: BedrockFoundationModel[],
): ProviderModelOption[] => {
  const modelsById = new Map(models.map((model) => [model.id, model]));
  const newestProfileByModel = new Map<string, string>();
  const rows = profiles.flatMap((profile) => {
    const model = modelsById.get(profile.modelId);
    if (!model) {
      return [];
    }

    if (profile.createdAt > (newestProfileByModel.get(model.id) ?? '')) {
      newestProfileByModel.set(model.id, profile.createdAt);
    }
    const pinnedIndex = CLAUDE_PINNED_MODEL_OPTIONS.findIndex(
      (option) => option.value === toClaudePinnedModelId(model.id),
    );
    return [{ profile, model, pinnedIndex: pinnedIndex === -1 ? Number.MAX_SAFE_INTEGER : pinnedIndex }];
  });
  rows.sort((left, right) => (
    left.pinnedIndex - right.pinnedIndex
    || (newestProfileByModel.get(right.model.id) ?? '').localeCompare(newestProfileByModel.get(left.model.id) ?? '')
    || left.model.id.localeCompare(right.model.id)
    || left.profile.id.localeCompare(right.profile.id)
  ));

  return rows.map(({ profile, model, pinnedIndex }) => {
    const name = model.name.replace(/^Claude /, '');
    const geography = formatBedrockGeography(profile.id, 'anthropic');
    const description = [profile.description, model.legacy ? 'Legacy on Amazon Bedrock.' : '']
      .filter(Boolean)
      .join(' ');
    const effort = CLAUDE_PINNED_MODEL_OPTIONS[pinnedIndex]?.effort;
    return {
      value: profile.id,
      label: geography ? `${name} (${geography})` : name,
      ...(description ? { description } : {}),
      // Copied: the two profiles of one release must not share the arrays.
      ...(effort ? { effort: structuredClone(effort) } : {}),
    };
  });
};

/** How long the SDK's model query may take before the curated catalog stands in. */
const CLAUDE_MODELS_TIMEOUT_MS = 20_000;

/**
 * Asks Claude Code which models this account and deployment offer, without a
 * prompt (no model call) and with `persistSession: false`, so no session file
 * is written. Any failure or timeout yields [], so the curated catalog stands in.
 */
const readInstalledClaudeModels = async (): Promise<ModelInfo[]> => {
  const executable = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  // The query only needs its control channel: the prompt stream never yields a message.
  const idle: AsyncIterable<SDKUserMessage> = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
  const instance = query({
    prompt: idle,
    options: {
      cwd: os.homedir(),
      persistSession: false,
      env: { CLAUDE_CODE_ENTRYPOINT: 'claudecodeui', ...process.env },
      ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      instance.supportedModels(),
      new Promise<ModelInfo[]>((resolve) => { timer = setTimeout(() => resolve([]), CLAUDE_MODELS_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    instance.close();
  }
};

/**
 * Adds the models Claude Code reports that the curated catalog does not know
 * (a new release, a deployment-specific id) after the curated entries, which
 * keep their hand-written labels, effort defaults and ultracode options.
 * Used by ClaudeProviderModels and provider-model-listing tests.
 */
export function mergeClaudeModelCatalog(reported: ModelInfo[]): ProviderModelsDefinition {
  const known = new Set(CLAUDE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value));
  const extra: ProviderModelOption[] = [];
  for (const model of reported) {
    const value = typeof model.value === 'string' ? model.value.trim() : '';
    if (!value || /\s/.test(value) || known.has(value)) continue;
    known.add(value);
    const levels = model.supportsEffort ? (model.supportedEffortLevels ?? []) : [];
    extra.push({
      value,
      label: model.displayName || value,
      ...(model.description ? { description: model.description } : {}),
      ...(levels.length > 0 ? {
        effort: {
          ...(levels.includes('high') ? { default: 'high' } : {}),
          values: levels.map((level) => ({ value: level })),
        },
      } : {}),
    });
  }
  return extra.length === 0
    ? CLAUDE_PREDEFINED_MODELS
    : { ...CLAUDE_PREDEFINED_MODELS, OPTIONS: [...CLAUDE_PREDEFINED_MODELS.OPTIONS, ...extra] };
}

/** The neighbours this adapter reads Amazon Bedrock and CLI models through, replaceable in tests. */
type ClaudeProviderModelsDependencies = {
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  readModels?: () => Promise<ModelInfo[]>;
  now?: () => number;
};

export class ClaudeProviderModels implements IProviderModels {
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly listing: CachedModelListing<ModelInfo>;

  constructor(
    dependencies: ClaudeProviderModelsDependencies | (() => Promise<ModelInfo[]>) = {},
    now: () => number = Date.now,
  ) {
    const deps: ClaudeProviderModelsDependencies = typeof dependencies === 'function'
      ? { readModels: dependencies, now, readBedrockTarget: async () => null }
      : dependencies;
    this.readBedrockTarget = deps.readBedrockTarget
      ?? (() => new ClaudeProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = deps.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.listing = new CachedModelListing(deps.readModels ?? readInstalledClaudeModels, deps.now ?? now);
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Lists Amazon Bedrock's Claude models again and returns the catalog built from them. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The curated catalog augmented with installed CLI models, or while the CLI
   * runs on Amazon Bedrock the alias rows followed by the models Bedrock lists.
   * Until a listing has succeeded the built-in catalog stands in.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      const reported = await this.listing.read();
      return reported ? mergeClaudeModelCatalog(reported) : CLAUDE_PREDEFINED_MODELS;
    }

    const { options, source } = await this.loadBedrockCatalog({
      provider: 'claude',
      target,
      refresh,
      build: async (bedrock) => ({
        options: buildClaudeBedrockModelOptions(
          await bedrock.listInferenceProfiles(),
          await bedrock.listFoundationModels('Anthropic'),
        ),
      }),
    });
    return {
      OPTIONS: options ? [...CLAUDE_ALIAS_MODEL_OPTIONS, ...options] : CLAUDE_PREDEFINED_MODELS.OPTIONS,
      DEFAULT: CLAUDE_PREDEFINED_MODELS.DEFAULT,
      BEDROCK: source,
    };
  }

  async getCurrentActiveModel(sessionId?: string): Promise<ProviderCurrentActiveModel> {
    if (!sessionId?.trim()) {
      return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
    }

    try {
      const jsonlPath = sessionsDb.getSessionById(sessionId)?.jsonl_path;
      const activeModel = jsonlPath
        ? await readClaudeSessionModelFromJsonl(sessionId, jsonlPath)
        : null;
      if (activeModel?.model) {
        return activeModel;
      }
    } catch {
      // Fall through to the provider default when the session-backed lookup fails.
    }

    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
