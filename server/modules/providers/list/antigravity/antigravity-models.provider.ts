import { runAntigravityCommand } from '@/modules/providers/list/antigravity/antigravity-cli.js';
import {
  CliModelListing,
  type CliModelListingStore,
} from '@/modules/providers/shared/models/cli-model-listing.js';
import type {
  IProviderModels,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderModelOption,
} from '@/shared/index.js';
import { buildDefaultProviderCurrentActiveModel, parseAntigravityModelVariant } from '@/shared/index.js';

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Lists a reasoning family once and retains the exact ID for each available
 * level. No default level is set: an untouched control sends none, and the CLI
 * then applies its own for that model, which its listing does not name.
 */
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

    const [firstMember] = members.values();
    const label = firstMember.label === firstMember.value
      ? family
      : firstMember.label.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '');
    visible.set(family, {
      ...firstMember,
      ...baseOption,
      value: family,
      label: baseOption?.label || label || family,
      effort: {
        values: EFFORT_LEVELS.flatMap((value) => {
          const member = members.get(value);
          return member ? [{ value, modelId: member.value }] : [];
        }),
      },
    });
  }
  return [...visible.values()];
}

/**
 * The built-in catalog: only the CLI's own choice of model. Which models exist
 * depends on the account, and the CLI refuses to start on one it does not
 * offer, so none is named here. The Antigravity runtime starts the CLI without
 * a model for it. Used by the runtime, the models adapter and the tests.
 */
export const ANTIGRAVITY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'default', label: 'Default', description: 'The model the Antigravity CLI is set to' },
  ],
  DEFAULT: 'default',
};

/**
 * Used by the Antigravity runtime to turn the picked model and thinking level
 * into CLI flags. A level the model does not offer is left out, as the other
 * providers do, so the model runs at its own default.
 */
export function resolveAntigravityModelArgs(
  catalog: ProviderModelsDefinition,
  model: string | undefined,
  effort: string,
): string[] {
  if (!model) return [];
  const level = catalog.OPTIONS.find((option) => option.value === model)
    ?.effort?.values.find((candidate) => candidate.value === effort);
  if (level?.modelId) return ['--model', level.modelId];
  return level ? ['--model', model, '--effort', effort] : ['--model', model];
}

const MODELS_TIMEOUT_MS = 20_000;

/** Used by the auth check and the model catalog: `agy models` answers whether the account works and what it may use. */
export const runAntigravityModelsCommand = () => runAntigravityCommand(['models'], { timeoutMs: MODELS_TIMEOUT_MS });

/** Used by the auth check and the model catalog to read the models `agy models` printed. */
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

/** The neighbours this adapter reads its models through, replaceable in tests. */
type AntigravityProviderModelsDependencies = {
  /** Resolves to what `agy models` printed, and rejects when it failed. */
  readListing?: () => Promise<string>;
  /** Keeps the CLI's last good listing across restarts; without one it is only cached. */
  listingStore?: CliModelListingStore<ProviderModelOption[]>;
};

const readAntigravityListing = async (): Promise<string> => {
  const { exitCode, stdout, error } = await runAntigravityModelsCommand();
  if (error || exitCode !== 0) {
    throw error ?? new Error(`agy models exited with code ${exitCode ?? 'unknown'}.`);
  }
  return stdout;
};

/** Used by AntigravityProvider to offer the models the CLI lists for the account signed in. */
export class AntigravityProviderModels implements IProviderModels {
  private readonly cliModels: CliModelListing<ProviderModelOption[]>;

  constructor(dependencies: AntigravityProviderModelsDependencies = {}) {
    const readListing = dependencies.readListing ?? readAntigravityListing;
    this.cliModels = new CliModelListing(
      async () => {
        const rows = parseAntigravityModelRows(await readListing());
        // An empty listing is a failed one: it must not replace the last good one.
        if (rows.length === 0) {
          throw new Error('The Antigravity CLI listed no models.');
        }
        return rows;
      },
      { store: dependencies.listingStore },
    );
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.buildCatalog(await this.cliModels.read());
  }

  /** Runs `agy models` again and returns the catalog built from it. */
  async refreshSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.buildCatalog(await this.cliModels.refresh());
  }

  /** Resolves the default active model from the current AGY catalog. */
  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }

  /** The CLI's own choice first, then the models it lists, once it has listed any. */
  private buildCatalog(listed: ProviderModelOption[] | null): ProviderModelsDefinition {
    return {
      OPTIONS: [
        ...ANTIGRAVITY_PREDEFINED_MODELS.OPTIONS,
        ...withReasoningEffort(listed ?? []).map((option) => ({ ...option, fromCli: true })),
      ],
      DEFAULT: ANTIGRAVITY_PREDEFINED_MODELS.DEFAULT,
    };
  }
}
