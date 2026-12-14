import os from 'node:os';
import path from 'node:path';

import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type {
  IProviderAuth,
  IProviderMcp,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSessions,
  IProviderSkills,
} from '@/shared/interfaces.js';
import type {
  CliVersionProbe,
  LLMProvider,
  McpScope,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderModelsDefinition,
  ProviderMcpServer,
  ProviderSkillSource,
  UpsertProviderMcpServerInput,
} from '@/shared/types.js';
import {
  AppError,
  isNewerVersion,
  probeCliVersion,
  readJsonConfig,
  readStringArray,
  readStringRecord,
  writeJsonConfig,
} from '@/shared/utils.js';

import type { AcpAccountProbe } from './acp-account.js';
import type { AcpModelCache } from './acp-model-cache.js';
import { createAcpRuntime, type AcpProviderPreset } from './acp-runtime.js';
import { AcpSessionsProvider } from './acp-sessions.provider.js';

/**
 * Everything CloudCLI needs to run one ACP agent as a provider. Adding an ACP
 * harness takes one definition (with its preset, account probe and model
 * cache) and a subclass of AcpProvider, plus the places that list providers by
 * name: the `LLMProvider` union (server/shared/types.ts and src/shared/types.ts),
 * provider.registry.ts, a database migration widening the provider CHECK
 * constraints (server/modules/database), the provider services that switch on
 * the id (capabilities, CLI, usage), and the frontend's provider lists, logo,
 * labels and i18n strings.
 */
export type AcpProviderDefinition = {
  /** Runtime preset: command, args, permission and model/effort mapping. */
  preset: AcpProviderPreset;
  /** Human name of the CLI, used in status and error messages, e.g. "Antigravity CLI". */
  label: string;
  models: AcpModelCache;
  account: AcpAccountProbe;
  /** Shown as the auth method when signed in. */
  authMethod: string;
  /**
   * The agent's stdio `mcpServers` JSON config, relative to home. Used by the
   * default MCP provider (user scope, stdio only, Gemini-style JSON).
   */
  mcpConfig: string[];
  /** Replaces the default MCP provider for agents with a different config layout. */
  createMcp?(provider: LLMProvider): IProviderMcp;
  /** Skill roots: project-relative and home-relative directories. */
  skillDirs: { project: string[]; user: string[] };
};

class AcpProviderAuth implements IProviderAuth {
  private readonly definition: AcpProviderDefinition;

  constructor(definition: AcpProviderDefinition) {
    this.definition = definition;
  }

  checkInstalled(): CliVersionProbe {
    return probeCliVersion(this.definition.preset.command());
  }

  async getStatus(options?: { force?: boolean }): Promise<ProviderAuthStatus> {
    const { preset, label, account: probe, authMethod } = this.definition;
    const { installed, exitCode, version: installedVersion } = this.checkInstalled();
    const minimum = preset.minimumVersion;
    const versionSupported = Boolean(installedVersion && (!minimum || !isNewerVersion(minimum, installedVersion)));
    if (!installed || exitCode !== 0 || !versionSupported) {
      return {
        provider: preset.provider, installed, installedVersion, authenticated: false, email: null, method: null,
        error: !installed || exitCode !== 0 ? `${label} is not installed` : `${label} ${minimum} or newer is required`,
      };
    }
    const account = await probe.get({ force: options?.force });
    return {
      provider: preset.provider, installed, installedVersion,
      authenticated: account.authenticated,
      // ACP has no standard account field; the agent's identity (plan name, email, …) is the closest.
      email: account.identity,
      method: account.authenticated ? authMethod : null,
      ...(account.authenticated ? {} : { error: account.error ?? probe.signInHint }),
    };
  }
}

class AcpProviderModels implements IProviderModels {
  private readonly cache: AcpModelCache;

  constructor(cache: AcpModelCache) {
    this.cache = cache;
  }

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return this.cache.get();
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return { model: this.cache.get().DEFAULT };
  }
}

/** User-scope stdio servers in an `mcpServers` JSON file (the Gemini-style layout most ACP agents use). */
class AcpJsonMcpProvider extends McpProvider {
  private readonly configPath: () => string;

  constructor(provider: LLMProvider, configPath: string[]) {
    // ACP agents seldom advertise HTTP MCP; keep them stdio-only until one does.
    super(provider, ['user'], ['stdio']);
    this.configPath = () => path.join(os.homedir(), ...configPath);
  }

  protected override getConfigLockKey(): string {
    return path.resolve(this.configPath());
  }

  protected async readScopedServers(_scope: McpScope): Promise<Record<string, unknown>> {
    const config = await readJsonConfig(this.configPath());
    return config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers as Record<string, unknown> : {};
  }

  protected async writeScopedServers(_scope: McpScope, _workspacePath: string, servers: Record<string, unknown>): Promise<void> {
    const config = await readJsonConfig(this.configPath());
    config.mcpServers = servers;
    await writeJsonConfig(this.configPath(), config);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (!input.command?.trim()) throw new AppError('command is required for stdio MCP servers.', { code: 'MCP_COMMAND_REQUIRED', statusCode: 400 });
    return { command: input.command, args: input.args ?? [], env: input.env ?? {} };
  }

  protected normalizeServerConfig(scope: McpScope, name: string, rawConfig: unknown): ProviderMcpServer | null {
    if (!rawConfig || typeof rawConfig !== 'object') return null;
    const config = rawConfig as Record<string, unknown>;
    if (typeof config.command !== 'string') return null;
    return {
      provider: this.provider, name, scope, transport: 'stdio', command: config.command,
      args: readStringArray(config.args), env: readStringRecord(config.env),
    };
  }
}

class AcpSkillsProvider extends SkillsProvider {
  private readonly dirs: { project: string[]; user: string[] };

  constructor(provider: LLMProvider, dirs: { project: string[]; user: string[] }) {
    super(provider);
    this.dirs = dirs;
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    return [
      { scope: 'project', rootDir: path.join(workspacePath, ...this.dirs.project), commandPrefix: '/' },
      { scope: 'user', rootDir: path.join(os.homedir(), ...this.dirs.user), commandPrefix: '/' },
    ];
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return { scope: 'user', rootDir: path.join(os.homedir(), ...this.dirs.user), commandPrefix: '/' };
  }
}

/** App-created rows are authoritative; an agent's native history format is not a stable public API. */
class AcpSessionSynchronizer implements IProviderSessionSynchronizer {
  async synchronize(): Promise<number> { return 0; }
  async synchronizeFile(): Promise<string | null> { return null; }
}

/** A provider assembled from an ACP definition. */
export class AcpProvider extends AbstractProvider {
  readonly runtime: IProviderRuntime;
  readonly models: IProviderModels;
  readonly mcp: IProviderMcp;
  readonly auth: IProviderAuth;
  readonly skills: IProviderSkills;
  readonly sessions: IProviderSessions;
  readonly sessionSynchronizer: IProviderSessionSynchronizer;

  constructor(definition: AcpProviderDefinition) {
    const id = definition.preset.provider;
    super(id);
    this.runtime = createAcpRuntime(definition.preset);
    this.models = new AcpProviderModels(definition.models);
    this.mcp = definition.createMcp?.(id) ?? new AcpJsonMcpProvider(id, definition.mcpConfig);
    this.auth = new AcpProviderAuth(definition);
    this.skills = new AcpSkillsProvider(id, definition.skillDirs);
    this.sessions = new AcpSessionsProvider(id);
    this.sessionSynchronizer = new AcpSessionSynchronizer();
  }
}
