import { readFile } from 'node:fs/promises';
import os from 'node:os';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ModelInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import { sessionsDb } from '@/modules/database/index.js';
import { ClaudeProviderAuth } from '@/modules/providers/list/claude/claude-auth.provider.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import { claudeModelRestrictionsService } from '@/modules/providers/services/claude-model-restrictions.service.js';
import type { ClaudeModelRestrictions } from '@/modules/providers/services/claude-model-restrictions.service.js';
import {
  addListedModelOptions,
  CliModelListing,
  isListedModelId,
  type CliModelListingStore,
} from '@/modules/providers/shared/models/cli-model-listing.js';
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
      description: 'Use the model set in your Claude settings, or the recommended one for your account.',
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

/** What this catalog reads of one model the Claude Code CLI reports. */
export type ClaudeListedModel = Pick<
  ModelInfo,
  'value' | 'resolvedModel' | 'displayName' | 'supportedEffortLevels'
>;

/** How long the CLI may take to report its models before the attempt counts as failed. */
const CLAUDE_MODELS_TIMEOUT_MS = 30_000;

/**
 * Asks the Claude Code CLI which models it offers this install: the list its
 * own `/model` picker shows, which follows the account and the CLI version, so
 * it names a new release as soon as the CLI knows it.
 *
 * The prompt stream never yields, so no turn runs and nothing is sent to the
 * model. `persistSession: false` keeps the CLI from writing a transcript, which
 * the session list would otherwise show as a stray chat (the reason this lookup
 * was switched off before). No settings files are read and no MCP servers are
 * started: hooks and servers must not run on a catalog refresh. The CLI still
 * sees the server's environment, so model overrides set there apply.
 */
const readClaudeCliModels = async (startQuery: typeof query): Promise<ClaudeListedModel[]> => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  // Ends without a message once released, which also closes the CLI's stdin.
  const prompt: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: () => ({
      next: () => held.then((): IteratorResult<SDKUserMessage> => ({ done: true, value: undefined })),
    }),
  };
  const abortController = new AbortController();
  const executablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  const queryInstance = startQuery({
    prompt,
    options: {
      abortController,
      cwd: os.homedir(),
      persistSession: false,
      settingSources: [],
      strictMcpConfig: true,
      ...(executablePath ? { pathToClaudeCodeExecutable: executablePath } : {}),
    },
  });

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('The Claude Code CLI did not list its models in time.')),
      CLAUDE_MODELS_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([queryInstance.supportedModels(), timedOut]);
  } finally {
    clearTimeout(timer);
    release();
    abortController.abort();
    queryInstance.close();
  }
};

/**
 * Model ids the built-in catalog offers. An alias Claude Code reports counts as
 * known when its own id is; the release it resolves to is checked separately.
 */
const CLAUDE_BUILT_IN_IDS = new Set(CLAUDE_PREDEFINED_MODELS.OPTIONS.map((option) => option.value));

/**
 * Turns the CLI's list into rows the built-in catalog lacks: in practice a
 * release newer than this CloudCLI version, which Claude Code reports either
 * under its exact id or as what an alias such as `opus` resolves to. Each is
 * offered pinned, like the built-in versions. `default` is skipped: its label
 * names the choice, not the release, and the release always has a row of its own.
 *
 * Effort levels are the CLI's own. No default is set, so an untouched control
 * sends no effort and Claude Code applies its own for that model. Ultracode is
 * added on the same terms as the built-in rows: xhigh-capable, not Haiku.
 */
const buildClaudeListedModelOptions = (listed: ClaudeListedModel[]): ProviderModelOption[] => {
  const options: ProviderModelOption[] = [];
  const seen = new Set<string>();
  for (const model of listed) {
    if (!model || model.value === 'default') {
      continue;
    }
    const id = model.resolvedModel?.trim() || model.value?.trim();
    if (!isListedModelId(id) || CLAUDE_BUILT_IN_IDS.has(id) || seen.has(id)) {
      continue;
    }
    seen.add(id);

    const label = typeof model.displayName === 'string' && model.displayName.trim()
      ? model.displayName.trim()
      : id;
    const levels = (Array.isArray(model.supportedEffortLevels) ? model.supportedEffortLevels : [])
      .filter((level): level is NonNullable<ModelInfo['supportedEffortLevels']>[number] => (
        typeof level === 'string' && /^[a-z]+$/.test(level)
      ));
    const ultracode = levels.includes('xhigh') && !/haiku/i.test(id);
    options.push({
      value: id,
      fromCli: true,
      label,
      description: `Pinned to ${label}.`,
      ...(levels.length > 0
        ? {
          effort: {
            values: [
              ...levels.map((value) => ({ value })),
              ...(ultracode ? [{ ...ULTRACODE_EFFORT_OPTION }] : []),
            ],
          },
        }
        : {}),
    });
  }
  return options;
};

/** Where pinned versions start in the built-in catalog; new releases go first among them. */
const CLAUDE_FIRST_PINNED_INDEX = CLAUDE_PREDEFINED_MODELS.OPTIONS.indexOf(CLAUDE_PINNED_MODEL_OPTIONS[0]);

/**
 * The built-in catalog plus the releases the CLI reports that it lacks. With
 * nothing to add it is the built-in catalog itself.
 */
const withClaudeListedModels = (listed: ClaudeListedModel[] | null): ProviderModelsDefinition => {
  const added = listed ? buildClaudeListedModelOptions(listed) : [];
  if (added.length === 0) {
    return CLAUDE_PREDEFINED_MODELS;
  }
  return {
    ...CLAUDE_PREDEFINED_MODELS,
    OPTIONS: addListedModelOptions(CLAUDE_PREDEFINED_MODELS.OPTIONS, added, CLAUDE_FIRST_PINNED_INDEX),
  };
};

/** The neighbours this adapter reads its models through, replaceable in tests. */
type ClaudeProviderModelsDependencies = {
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  readModelRestrictions?: () => Promise<ClaudeModelRestrictions | null>;
  /** The Agent SDK's `query`, which starts the CLI that lists its models. */
  startQuery?: typeof query;
  listCliModels?: () => Promise<ClaudeListedModel[]>;
  /** Keeps the CLI's last good listing across restarts; without one it is only cached. */
  listingStore?: CliModelListingStore<ClaudeListedModel[]>;
};

export class ClaudeProviderModels implements IProviderModels {
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly readModelRestrictions: () => Promise<ClaudeModelRestrictions | null>;
  private readonly cliModels: CliModelListing<ClaudeListedModel[]>;

  constructor(dependencies: ClaudeProviderModelsDependencies = {}) {
    this.readBedrockTarget = dependencies.readBedrockTarget
      ?? (() => new ClaudeProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = dependencies.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.readModelRestrictions = dependencies.readModelRestrictions
      ?? (() => claudeModelRestrictionsService.read());
    this.cliModels = new CliModelListing(
      dependencies.listCliModels ?? (() => readClaudeCliModels(dependencies.startQuery ?? query)),
      { store: dependencies.listingStore },
    );
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Lists the CLI's, or Amazon Bedrock's, Claude models again and returns the catalog built from them. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The CLI's model restrictions as a filter for rows from outside this
   * adapter's catalog: the Providers service applies it to the user's own models.
   */
  async readModelFilter(): Promise<(options: ProviderModelOption[]) => ProviderModelOption[]> {
    const restrictions = await this.readModelRestrictions();
    return (options) => claudeModelRestrictionsService.filterOptions(options, restrictions);
  }

  /**
   * The catalog the picker shows: every model CloudCLI knows, less the ones the
   * CLI's own model restrictions (`availableModels`, `deniedModels`) rule out.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const catalog = await this.readUnrestrictedCatalog(refresh);
    const restrictions = await this.readModelRestrictions();
    return restrictions
      ? { ...catalog, OPTIONS: claudeModelRestrictionsService.filterOptions(catalog.OPTIONS, restrictions) }
      : catalog;
  }

  /**
   * The built-in catalog plus the releases the Claude Code CLI reports that it
   * lacks, or while the CLI runs on Amazon Bedrock the alias rows followed by
   * the models Bedrock lists. Until a listing has succeeded the built-in
   * catalog stands in.
   */
  private async readUnrestrictedCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      return withClaudeListedModels(
        await (refresh ? this.cliModels.refresh() : this.cliModels.read()),
      );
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
