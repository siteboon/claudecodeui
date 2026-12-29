import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import { createCodexProcessEnv, resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import {
  addListedModelOptions,
  CliModelListing,
  isListedModelId,
  type CliModelListingStore,
} from '@/modules/providers/shared/models/cli-model-listing.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  BedrockTarget,
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  formatBedrockGeography,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/** Curated Codex catalog shipped as immutable CloudCLI defaults. */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  // Chats run the bundled `@openai/codex` CLI (or the user's own Codex when it
  // is newer), which takes model metadata from its own bundled catalog
  // (`codex debug models --bundled`), from a slug-prefix match against that
  // catalog, or (signed in to ChatGPT) from OpenAI's remote catalog; anything
  // else runs on fallback metadata. So every entry must be one of the bundled
  // catalog's exact slugs, which codex-models.test.ts checks.
  OPTIONS: [
    {
      value: 'gpt-6-astra',
      label: 'GPT-6 Astra',
      description: 'Our most capable model for complex, demanding work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6.1-sol',
      label: 'GPT-6.1 Sol',
      description: 'Latest workhorse model for coding and everyday work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6.1-terra',
      label: 'GPT-6.1 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-sol',
      label: 'GPT-6 Sol',
      description: 'Workhorse model for coding and everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-luna',
      label: 'GPT-6 Luna',
      description: 'Fast and affordable model for easier tasks.',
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
      value: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      description: 'Latest frontier agentic coding model.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-terra',
      label: 'GPT-5.6 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-luna',
      label: 'GPT-5.6 Luna',
      description: 'Fast and affordable agentic coding model.',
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
      value: 'gpt-5.5',
      label: 'GPT-5.5',
      description: 'Frontier model for complex coding, research, and real-world work.',
      effort: {
        default: 'medium',
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
      },
    },
  ],
  DEFAULT: 'gpt-5.6-sol',
};

const CODEX_CONFIG_PATH = path.join(os.homedir(), '.codex', 'config.toml');

const CODEX_CLI_CATALOG_TIMEOUT_MS = 30_000;
// The catalog holds each model's base instructions and runs to several hundred kilobytes.
const CODEX_CLI_CATALOG_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Asks the Codex CLI for its model catalog, as parsed JSON. Signed in to
 * ChatGPT, the CLI answers with OpenAI's current catalog for the account, so
 * it names models newer than the CLI itself; otherwise with the catalog it
 * ships. Under a Bedrock model provider it answers with the ids that provider
 * takes. It reads them from a table it ships: the answer is the same in every
 * Region and for every account, and says nothing about what Bedrock has.
 */
const readCodexCliCatalog = (): Promise<unknown> => new Promise((resolve, reject) => {
  const cli = resolveCodexCli();
  if (!cli) {
    reject(new Error('The Codex CLI is not installed.'));
    return;
  }

  const child = execFile(
    cli.executablePath,
    ['debug', 'models'],
    {
      cwd: os.homedir(),
      env: createCodexProcessEnv(cli),
      timeout: CODEX_CLI_CATALOG_TIMEOUT_MS,
      maxBuffer: CODEX_CLI_CATALOG_MAX_BYTES,
    },
    (error, stdout) => {
      if (error) {
        reject(new Error(`The Codex CLI could not list its models: ${error.message.split('\n')[0]}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error('The Codex CLI printed a model list that is not JSON.'));
      }
    },
  );
  child.stdin?.end();
});

/**
 * The effort levels the Codex CLI's catalog gives one model, with its default
 * when that is one of them; undefined for a model without any.
 */
const readCodexEffort = (model: Record<string, unknown> | null): ProviderModelOption['effort'] => {
  const levels: unknown = model?.supported_reasoning_levels;
  const values = (Array.isArray(levels) ? levels : [])
    .map((level) => readOptionalString(readObjectRecord(level)?.effort))
    .filter((value): value is string => value !== undefined && /^[a-z]+$/.test(value));
  if (values.length === 0) {
    return undefined;
  }
  const defaultEffort = readOptionalString(model?.default_reasoning_level);
  return {
    ...(defaultEffort && values.includes(defaultEffort) ? { default: defaultEffort } : {}),
    values: values.map((value) => ({ value })),
  };
};

/**
 * Maps the Codex CLI's catalog to model options, keeping the models Bedrock
 * reports as available. `availableIds` is null when Bedrock could not be
 * asked, and every model the CLI lists is then kept.
 *
 * Label and description come from the built-in catalog's row of the same
 * model, where it has one. The label of an inference profile names its
 * geography. The effort levels are the CLI's own.
 */
const buildCodexBedrockModelOptions = (
  cliCatalog: unknown,
  availableIds: Set<string> | null,
): ProviderModelOption[] => {
  const models: unknown = readObjectRecord(cliCatalog)?.models;
  const options: ProviderModelOption[] = [];
  for (const entry of Array.isArray(models) ? models : []) {
    const model = readObjectRecord(entry);
    const id = readOptionalString(model?.slug);
    if (!id || model?.visibility !== 'list' || (availableIds && !availableIds.has(id))) {
      continue;
    }

    // `openai.gpt-6-sol` and `us.openai.gpt-6-sol` are both the built-in `gpt-6-sol`.
    const vendorIndex = id.indexOf('openai.');
    const builtInId = vendorIndex === -1 ? id : id.slice(vendorIndex + 'openai.'.length);
    const builtIn = CODEX_PREDEFINED_MODELS.OPTIONS.find((option) => option.value === builtInId);
    const label = builtIn?.label ?? readOptionalString(model?.display_name) ?? id;
    const geography = formatBedrockGeography(id, 'openai');
    const description = builtIn?.description ?? readOptionalString(model?.description);
    const effort = readCodexEffort(model);
    options.push({
      value: id,
      label: geography ? `${label} (${geography})` : label,
      ...(description ? { description } : {}),
      ...(effort ? { effort } : {}),
    });
  }
  return options;
};

/**
 * `GPT-6.3-Astra` as the built-in rows write it: `GPT-6.3 Astra`. The CLI's
 * display names join the version and the name with a hyphen, except where they
 * do not (`GPT-6.1 Terra`).
 */
const formatCodexDisplayName = (name: string): string => name.replace(/^(GPT-\d+(?:\.\d+)*)-(?=[A-Za-z])/, '$1 ');

/**
 * The models the Codex CLI lists for its picker (`visibility: list`), in its
 * own order, as rows. Labels, descriptions and effort levels, with the effort
 * default, are the CLI's. Throws on a catalog without a model list, so it counts
 * as a failed listing and does not replace the last good one.
 */
const buildCodexListedModelOptions = (cliCatalog: unknown): ProviderModelOption[] => {
  const models: unknown = readObjectRecord(cliCatalog)?.models;
  if (!Array.isArray(models)) {
    throw new Error('The Codex CLI printed a catalog without a model list.');
  }
  const options: ProviderModelOption[] = [];
  for (const entry of models) {
    const model = readObjectRecord(entry);
    const id = readOptionalString(model?.slug);
    if (!isListedModelId(id) || model?.visibility !== 'list') {
      continue;
    }

    const displayName = readOptionalString(model?.display_name);
    const description = readOptionalString(model?.description);
    const effort = readCodexEffort(model);
    options.push({
      value: id,
      fromCli: true,
      label: displayName ? formatCodexDisplayName(displayName) : id,
      ...(description ? { description } : {}),
      ...(effort ? { effort } : {}),
    });
  }
  return options;
};

/**
 * The built-in catalog plus the models the CLI lists that it lacks, each placed
 * where the CLI lists it: in front of the next built-in model that follows it
 * there. With nothing to add it is the built-in catalog itself.
 */
const withCodexListedModels = (listed: ProviderModelOption[] | null): ProviderModelsDefinition => {
  const options = listed
    ? addListedModelOptions(CODEX_PREDEFINED_MODELS.OPTIONS, listed)
    : CODEX_PREDEFINED_MODELS.OPTIONS;
  return options === CODEX_PREDEFINED_MODELS.OPTIONS
    ? CODEX_PREDEFINED_MODELS
    : { ...CODEX_PREDEFINED_MODELS, OPTIONS: options };
};

/** The neighbours this adapter reads its models through, replaceable in tests. */
type CodexProviderModelsDependencies = {
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  readCliCatalog?: () => Promise<unknown>;
  readConfiguredModel?: () => Promise<string | undefined>;
  /** Keeps the CLI's last good listing across restarts; without one it is only cached. */
  listingStore?: CliModelListingStore<ProviderModelOption[]>;
};

/** The `model` of ~/.codex/config.toml, which the CLI runs when a chat names none. */
const readCodexConfiguredModel = async (): Promise<string | undefined> => {
  try {
    const raw = await readFile(CODEX_CONFIG_PATH, 'utf8');
    return readOptionalString(readObjectRecord(TOML.parse(raw))?.model);
  } catch {
    return undefined;
  }
};

/** Provider registry model adapter for Codex predefined models and active config. */
export class CodexProviderModels implements IProviderModels {
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly readCliCatalog: () => Promise<unknown>;
  private readonly readConfiguredModel: () => Promise<string | undefined>;
  private readonly cliModels: CliModelListing<ProviderModelOption[]>;

  constructor(dependencies: CodexProviderModelsDependencies = {}) {
    this.readBedrockTarget = dependencies.readBedrockTarget
      ?? (() => new CodexProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = dependencies.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.readCliCatalog = dependencies.readCliCatalog ?? readCodexCliCatalog;
    this.readConfiguredModel = dependencies.readConfiguredModel ?? readCodexConfiguredModel;
    this.cliModels = new CliModelListing(
      async () => buildCodexListedModelOptions(await this.readCliCatalog()),
      { store: dependencies.listingStore },
    );
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Lists the CLI's, or Amazon Bedrock's, models again and returns the catalog built from them. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The built-in catalog plus the models the CLI lists that it lacks, or while
   * config.toml selects a Bedrock model provider the models the CLI lists for
   * that provider and Bedrock reports as available. The built-in ids are
   * OpenAI's own and Bedrock takes none of them. They stand in only when the
   * CLI cannot list its models at all.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      return withCodexListedModels(
        await (refresh ? this.cliModels.refresh() : this.cliModels.read()),
      );
    }

    const { options, source } = await this.loadBedrockCatalog({
      provider: 'codex',
      target,
      refresh,
      build: async (bedrock) => {
        const cliCatalog = await this.readCliCatalog();
        try {
          const availableIds = target.endpoint === 'mantle'
            ? await bedrock.listMantleModelIds()
            : (await bedrock.listInferenceProfiles()).map((profile) => profile.id);
          return { options: buildCodexBedrockModelOptions(cliCatalog, new Set(availableIds)) };
        } catch (error) {
          // The CLI's list still names ids its Bedrock provider takes.
          return {
            options: buildCodexBedrockModelOptions(cliCatalog, null),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    });
    if (!options) {
      return { ...CODEX_PREDEFINED_MODELS, BEDROCK: source };
    }

    const configuredModel = await this.readConfiguredModel();
    return {
      OPTIONS: options,
      DEFAULT: options.find((option) => option.value === configuredModel)?.value ?? options[0].value,
      BEDROCK: source,
    };
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    const model = await this.readConfiguredModel();
    return model ? { model } : buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
