import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import { createCodexProcessEnv, resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import {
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

/** One row of the fallback catalog below, with the effort levels given weakest first. */
const codexFallbackModel = (
  value: string,
  label: string,
  description: string,
  defaultEffort: string,
  effortLevels: string[],
): ProviderModelOption => ({
  value,
  label,
  description,
  effort: { default: defaultEffort, values: effortLevels.map((level) => ({ value: level })) },
});

/**
 * The Codex catalog served only while the Codex CLI cannot list its models
 * (see CodexProviderModels.readCatalog). Whenever it can, the picker shows the
 * CLI's own list instead: the models this install's account is offered, with
 * the CLI's names, descriptions and effort levels.
 *
 * It is a copy of the list the bundled `@openai/codex` CLI ships
 * (`codex debug models --bundled`, the models it shows in its picker), in the
 * CLI's picker order, taken at 0.180.0. Update it with the bundled CLI:
 * codex-models.test.ts fails when the two differ.
 */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    codexFallbackModel('gpt-6.3-astra', 'GPT-6.3 Astra', 'Our most capable and intuitive model.', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']),
    codexFallbackModel('gpt-6.2-sol', 'GPT-6.2 Sol', 'Fast, go-to model for coding and everyday work.', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-6.2-astra', 'GPT-6.2 Astra', 'Previous generation model for complex coding and professional work.', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-6.1-terra', 'GPT-6.1 Terra', 'Efficient model that excels at visual understanding and computer use.', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-6.1-sol', 'GPT-6.1 Sol', 'Previous generation model for coding and everyday work.', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-6-astra', 'GPT-6 Astra', 'Previous generation model for complex coding and professional work.', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-6-sol', 'GPT-6 Sol', 'Legacy model for coding and everyday work.', 'medium', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-6-luna', 'GPT-6 Luna', 'Fast and affordable model for easier tasks.', 'medium', ['low', 'medium', 'high', 'xhigh', 'max']),
    codexFallbackModel('gpt-5.6-sol', 'GPT-5.6 Sol', 'Legacy model for coding and everyday work.', 'low', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-5.6-terra', 'GPT-5.6 Terra', 'Legacy balanced model for agentic coding.', 'medium', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    codexFallbackModel('gpt-5.6-luna', 'GPT-5.6 Luna', 'Legacy fast model for simpler tasks.', 'medium', ['low', 'medium', 'high', 'xhigh', 'max']),
    codexFallbackModel('gpt-5.5', 'GPT-5.5', 'Legacy coding model.', 'medium', ['low', 'medium', 'high', 'xhigh']),
  ],
  // The first model, as in a listed catalog: the one Codex itself starts on.
  DEFAULT: 'gpt-6.3-astra',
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
 * `GPT-6.3-Astra` as the picker writes it: `GPT-6.3 Astra`. The CLI's
 * display names join the version and the name with a hyphen, except where they
 * do not (`GPT-6.1 Terra`).
 */
const formatCodexDisplayName = (name: string): string => name.replace(/^(GPT-\d+(?:\.\d+)*)-(?=[A-Za-z])/, '$1 ');

/**
 * Maps the Codex CLI's catalog to model options, keeping the models Bedrock
 * reports as available. `availableIds` is null when Bedrock could not be
 * asked, and every model the CLI lists is then kept.
 *
 * Label, description and effort levels are the CLI's own. The label of an
 * inference profile names its geography.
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

    const displayName = readOptionalString(model?.display_name);
    const label = displayName ? formatCodexDisplayName(displayName) : id;
    const geography = formatBedrockGeography(id, 'openai');
    const description = readOptionalString(model?.description);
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
 * The models the Codex CLI lists for its picker (`visibility: list`) as rows,
 * in the order its picker shows them: by `priority`, lowest first. Labels,
 * descriptions and effort levels, with the effort default, are the CLI's.
 * Throws on a catalog without a model list, so it counts as a failed listing
 * and does not replace the last good one.
 */
const buildCodexListedModelOptions = (cliCatalog: unknown): ProviderModelOption[] => {
  const models: unknown = readObjectRecord(cliCatalog)?.models;
  if (!Array.isArray(models)) {
    throw new Error('The Codex CLI printed a catalog without a model list.');
  }
  const rows: Array<{ option: ProviderModelOption; priority: number }> = [];
  const seen = new Set<string>();
  for (const entry of models) {
    const model = readObjectRecord(entry);
    const id = readOptionalString(model?.slug);
    if (!isListedModelId(id) || model?.visibility !== 'list' || seen.has(id)) {
      continue;
    }
    seen.add(id);

    const displayName = readOptionalString(model?.display_name);
    const description = readOptionalString(model?.description);
    const effort = readCodexEffort(model);
    rows.push({
      option: {
        value: id,
        fromCli: true,
        label: displayName ? formatCodexDisplayName(displayName) : id,
        ...(description ? { description } : {}),
        ...(effort ? { effort } : {}),
      },
      // A model without a priority keeps its place after the ones that have one.
      priority: typeof model?.priority === 'number' ? model.priority : Number.POSITIVE_INFINITY,
    });
  }
  // Stable, so models of one priority stay in the order the CLI printed them.
  return rows
    .sort((left, right) => (left.priority === right.priority ? 0 : left.priority - right.priority))
    .map((row) => row.option);
};

/**
 * The catalog for a CLI listing. The listed models are the catalog: the
 * built-in rows are not mixed in, because the list follows the account, and a
 * built-in model the account lacks fails on its first message.
 *
 * The default is the `model` of ~/.codex/config.toml when the CLI lists it,
 * else the first listed model. Both are what the Codex CLI itself starts on.
 *
 * Without a listing, or with one that names no model, the built-in catalog
 * stands in.
 */
const buildCodexListedCatalog = (
  listed: ProviderModelOption[] | null,
  configuredModel: string | undefined,
): ProviderModelsDefinition => {
  if (!listed || listed.length === 0) {
    return CODEX_PREDEFINED_MODELS;
  }
  return {
    OPTIONS: listed,
    DEFAULT: listed.find((option) => option.value === configuredModel)?.value ?? listed[0].value,
  };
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

/** Provider registry model adapter for the Codex CLI's listed models and active config. */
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
   * The models the CLI lists for this install's account, or while config.toml
   * selects a Bedrock model provider the models the CLI lists for that provider
   * and Bedrock reports as available. The built-in catalog stands in only until
   * a listing has succeeded. Its ids are OpenAI's own and Bedrock takes none of
   * them.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      const listed = await (refresh ? this.cliModels.refresh() : this.cliModels.read());
      return buildCodexListedCatalog(listed, listed ? await this.readConfiguredModel() : undefined);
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
