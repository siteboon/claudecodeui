import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import { createCodexProcessEnv, resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import { bedrockModelsService } from '@/modules/providers/services/bedrock-models.service.js';
import { CachedModelListing } from '@/modules/providers/shared/models/cached-model-listing.js';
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
/** How long `codex debug models` may take before the curated catalog stands in. */
const CODEX_MODELS_TIMEOUT_MS = 15_000;
const CODEX_MODEL_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Turns `codex debug models` JSON into picker options: the models Codex's own
 * picker lists (`visibility: "list"`), in its priority order, with their
 * reasoning levels. The output is untrusted: malformed entries are dropped.
 * Used by CodexProviderModels and provider-model-listing tests.
 */
export function parseCodexModelCatalog(stdout: string): ProviderModelOption[] {
  const parsed = readObjectRecord(JSON.parse(stdout));
  const models = Array.isArray(parsed?.models) ? parsed.models : [];
  const listed: Array<{ priority: number; option: ProviderModelOption }> = [];
  for (const raw of models) {
    const model = readObjectRecord(raw);
    const slug = readOptionalString(model?.slug);
    if (!model || !slug || !CODEX_MODEL_SLUG_PATTERN.test(slug) || model.visibility !== 'list') continue;
    if (listed.some((entry) => entry.option.value === slug)) continue;
    const levels = (Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [])
      .map((level) => readOptionalString(readObjectRecord(level)?.effort))
      .filter((level): level is string => Boolean(level));
    const defaultLevel = readOptionalString(model.default_reasoning_level);
    const description = readOptionalString(model.description);
    listed.push({
      priority: typeof model.priority === 'number' ? model.priority : Number.MAX_SAFE_INTEGER,
      option: {
        value: slug,
        label: readOptionalString(model.display_name) ?? slug,
        ...(description ? { description } : {}),
        ...(levels.length > 0 ? {
          effort: {
            ...(defaultLevel && levels.includes(defaultLevel) ? { default: defaultLevel } : {}),
            values: levels.map((value) => ({ value })),
          },
        } : {}),
      },
    });
  }
  return listed.sort((a, b) => a.priority - b.priority).map((entry) => entry.option);
}

/**
 * Reads the model catalog of the Codex install chats run (see resolveCodexCli).
 * Signed in to ChatGPT, `codex debug models` returns the account's remote
 * catalog, which lists models newer than the curated one below; otherwise the
 * CLI's bundled one. Any failure yields [], so the curated catalog stands in.
 */
const readInstalledCodexModels = (): Promise<ProviderModelOption[]> => {
  const cli = resolveCodexCli();
  if (!cli) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(cli.command, [...cli.commandArgs, 'debug', 'models'], {
      env: createCodexProcessEnv(cli),
      timeout: CODEX_MODELS_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      shell: false,
    }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      try {
        resolve(parseCodexModelCatalog(String(stdout)));
      } catch {
        resolve([]);
      }
    });
  });
};

/**
 * Asks the Codex CLI for its model catalog, as parsed JSON. Under a Bedrock
 * model provider the CLI answers with the ids that provider takes. It reads
 * them from a table it ships: the answer is the same in every Region and for
 * every account, and says nothing about what Bedrock has.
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
    const effortLevels: unknown = model?.supported_reasoning_levels;
    const effortValues = (Array.isArray(effortLevels) ? effortLevels : [])
      .map((level) => readOptionalString(readObjectRecord(level)?.effort))
      .filter((value): value is string => Boolean(value));
    const defaultEffort = readOptionalString(model?.default_reasoning_level);
    options.push({
      value: id,
      label: geography ? `${label} (${geography})` : label,
      ...(description ? { description } : {}),
      ...(effortValues.length > 0
        ? {
          effort: {
            ...(defaultEffort ? { default: defaultEffort } : {}),
            values: effortValues.map((value) => ({ value })),
          },
        }
        : {}),
    });
  }
  return options;
};

/** The neighbours this adapter reads Amazon Bedrock and CLI models through, replaceable in tests. */
type CodexProviderModelsDependencies = {
  readBedrockTarget?: () => Promise<BedrockTarget | null>;
  loadBedrockCatalog?: typeof bedrockModelsService.loadCatalog;
  readCliCatalog?: () => Promise<unknown>;
  readConfiguredModel?: () => Promise<string | undefined>;
  readModels?: () => Promise<ProviderModelOption[]>;
  now?: () => number;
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

/**
 * Provider registry model adapter for Codex models and active config. The
 * picker shows the installed CLI's catalog when it can be read, Bedrock's
 * models when configured for Amazon Bedrock, and the curated catalog otherwise.
 */
export class CodexProviderModels implements IProviderModels {
  private readonly readBedrockTarget: () => Promise<BedrockTarget | null>;
  private readonly loadBedrockCatalog: typeof bedrockModelsService.loadCatalog;
  private readonly readCliCatalog: () => Promise<unknown>;
  private readonly readConfiguredModel: () => Promise<string | undefined>;
  private readonly listing: CachedModelListing<ProviderModelOption>;

  constructor(
    dependencies: CodexProviderModelsDependencies | (() => Promise<ProviderModelOption[]>) = {},
    now: () => number = Date.now,
  ) {
    const deps: CodexProviderModelsDependencies = typeof dependencies === 'function'
      ? { readModels: dependencies, now, readBedrockTarget: async () => null }
      : dependencies;
    this.readBedrockTarget = deps.readBedrockTarget
      ?? (() => new CodexProviderAuth().readBedrockTarget());
    this.loadBedrockCatalog = deps.loadBedrockCatalog ?? bedrockModelsService.loadCatalog;
    this.readCliCatalog = deps.readCliCatalog ?? readCodexCliCatalog;
    this.readConfiguredModel = deps.readConfiguredModel ?? readCodexConfiguredModel;
    this.listing = new CachedModelListing(deps.readModels ?? readInstalledCodexModels, deps.now ?? now);
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(false);
  }

  /** Lists Amazon Bedrock's models again and returns the catalog built from them. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.readCatalog(true);
  }

  /**
   * The installed CLI's catalog (falling back to the built-in catalog), or
   * while config.toml selects a Bedrock model provider the models the CLI
   * lists for that provider and Bedrock reports as available. The built-in
   * ids are OpenAI's own and Bedrock takes none of them. They stand in only
   * when the CLI cannot list its models at all.
   */
  private async readCatalog(refresh: boolean): Promise<ProviderModelsDefinition> {
    const target = await this.readBedrockTarget();
    if (!target) {
      const listed = await this.listing.read();
      if (!listed) return CODEX_PREDEFINED_MODELS;
      // The curated default stays while the CLI still lists it; else Codex's top model.
      const DEFAULT = listed.some((option) => option.value === CODEX_PREDEFINED_MODELS.DEFAULT)
        ? CODEX_PREDEFINED_MODELS.DEFAULT
        : listed[0]!.value;
      return { OPTIONS: listed, DEFAULT };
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
