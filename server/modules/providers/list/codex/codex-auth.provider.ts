import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { createCodexSystemConfigPathResolver, resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import type { IProviderAuth } from '@/shared/interfaces.js';
import type { BedrockTarget, CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

type CodexCredentialsStatus = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

/**
 * Codex's built-in model providers that authenticate with AWS:
 * `amazon-bedrock` calls Bedrock Mantle, `amazon-bedrock-runtime` calls
 * Bedrock Runtime.
 */
const CODEX_BEDROCK_PROVIDERS = ['amazon-bedrock', 'amazon-bedrock-runtime'];

const resolveSystemConfigPath = createCodexSystemConfigPathResolver();

export class CodexProviderAuth implements IProviderAuth {
  constructor(private readonly systemConfigPath?: string) {}

  /**
   * Checks whether the Codex CLI that chats run is available, and which version
   * it is: the user's own Codex when it is at least as new as the bundled
   * `@openai/codex`, else the bundled one (see codex-cli.ts).
   */
  checkInstalled(): CliVersionProbe {
    return resolveCodexCli()?.probe ?? { installed: false, exitCode: null, version: null };
  }

  /**
   * Returns Codex SDK availability and credential status.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    const credentials = await this.checkCredentials();

    return {
      installed,
      provider: 'codex',
      installedVersion,
      authenticated: credentials.authenticated,
      email: credentials.email,
      method: credentials.method,
      error: credentials.authenticated ? undefined : credentials.error || 'Not authenticated',
    };
  }

  /**
   * The directory the CLI keeps `config.toml` and `auth.json` in: `CODEX_HOME`
   * when it is set, `~/.codex` otherwise. The server passes its environment
   * to the CLI.
   */
  private resolveCodexHome(): string {
    return readOptionalString(process.env.CODEX_HOME) ?? path.join(os.homedir(), '.codex');
  }

  /** Reads the CLI's config.toml. A missing or unreadable file reads as empty. */
  private async loadConfig(configPath: string): Promise<Record<string, unknown>> {
    try {
      return readObjectRecord(TOML.parse(await readFile(configPath, 'utf8'))) ?? {};
    } catch {
      return {};
    }
  }

  private async readConfigLayers() {
    const systemPath = this.systemConfigPath ?? await resolveSystemConfigPath();
    return Promise.all([
      this.loadConfig(path.join(this.resolveCodexHome(), 'config.toml')),
      this.loadConfig(systemPath),
    ]);
  }

  /** Used by the models adapter to read the default from Codex's user and system settings. */
  async readConfiguredModel(): Promise<string | undefined> {
    const [user, system] = await this.readConfigLayers();
    return readOptionalString(user.model ?? system.model);
  }

  /**
   * Used by the Codex models adapter to list Amazon Bedrock's models: where
   * the CLI sends its Bedrock requests, or null when config.toml selects
   * another model provider. `profile` and `region` are the `aws` settings of
   * the provider in config.toml, which the CLI puts ahead of the environment.
   * With no `aws.profile`, a Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`
   * comes next, the order `findBedrockLabel` describes.
   */
  async readBedrockTarget(): Promise<BedrockTarget | null> {
    const [user, system] = await this.readConfigLayers();
    const providerId = readOptionalString(user.model_provider ?? system.model_provider);
    if (!providerId || !CODEX_BEDROCK_PROVIDERS.includes(providerId)) {
      return null;
    }

    // Codex merges provider tables recursively. Each user setting overrides
    // its system counterpart independently, including after a Runtime migration.
    const [userAws, systemAws] = [user, system].map((config) => {
      const provider = readObjectRecord(readObjectRecord(config.model_providers)?.[providerId]);
      return readObjectRecord(provider?.aws);
    });
    const profile = readOptionalString(userAws?.profile ?? systemAws?.profile);
    const region = readOptionalString(userAws?.region ?? systemAws?.region);
    const usesApiKey = !profile && Boolean(readOptionalString(process.env.AWS_BEARER_TOKEN_BEDROCK));
    return {
      endpoint: providerId === 'amazon-bedrock' ? 'mantle' : 'runtime',
      ...(profile ? { profile } : {}),
      ...(region ? { region } : {}),
      ...(usesApiKey ? { authentication: 'bearer' as const } : {}),
    };
  }

  /**
   * Returns the status label for an Amazon Bedrock setup, or null when
   * config.toml selects another model provider. On Bedrock the CLI
   * authenticates with AWS, and the label names the credential in the order
   * the CLI picks it: `aws.profile` of the provider in config.toml, then a
   * Bedrock API key, then the AWS SDK credential chain with `AWS_PROFILE`.
   * Only the provider is checked here. The AWS credential itself is not resolved.
   */
  private async findBedrockLabel(): Promise<string | null> {
    const target = await this.readBedrockTarget();
    if (!target) {
      return null;
    }

    if (target.profile) {
      return `Amazon Bedrock, AWS profile ${target.profile}`;
    }

    if (process.env.AWS_BEARER_TOKEN_BEDROCK?.trim()) {
      return 'Amazon Bedrock, API key';
    }

    const envProfile = readOptionalString(process.env.AWS_PROFILE);
    return envProfile ? `Amazon Bedrock, AWS profile ${envProfile}` : 'Amazon Bedrock';
  }

  /**
   * Checks the model provider first, then reads Codex auth.json for OAuth
   * tokens or an API key fallback.
   */
  private async checkCredentials(): Promise<CodexCredentialsStatus> {
    // The model provider decides how the CLI authenticates. On Bedrock a
    // ChatGPT login or an API key in auth.json is unused.
    const bedrockLabel = await this.findBedrockLabel();
    if (bedrockLabel) {
      return { authenticated: true, email: bedrockLabel, method: 'bedrock' };
    }

    try {
      const authPath = path.join(this.resolveCodexHome(), 'auth.json');
      const content = await readFile(authPath, 'utf8');
      const auth = readObjectRecord(JSON.parse(content)) ?? {};
      const tokens = readObjectRecord(auth.tokens) ?? {};
      const idToken = readOptionalString(tokens.id_token);
      const accessToken = readOptionalString(tokens.access_token);

      if (idToken || accessToken) {
        return {
          authenticated: true,
          email: idToken ? this.readEmailFromIdToken(idToken) : 'Authenticated',
          method: 'credentials_file',
        };
      }

      if (readOptionalString(auth.OPENAI_API_KEY)) {
        return { authenticated: true, email: 'API Key Auth', method: 'api_key' };
      }

      return { authenticated: false, email: null, method: null, error: 'No valid tokens found' };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        authenticated: false,
        email: null,
        method: null,
        error: code === 'ENOENT' ? 'Codex not configured' : error instanceof Error ? error.message : 'Failed to read Codex auth',
      };
    }
  }

  /**
   * Extracts the user email from a Codex id_token when a readable JWT payload exists.
   */
  private readEmailFromIdToken(idToken: string): string {
    try {
      const parts = idToken.split('.');
      if (parts.length >= 2) {
        const payload = readObjectRecord(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')));
        return readOptionalString(payload?.email) ?? readOptionalString(payload?.user) ?? 'Authenticated';
      }
    } catch {
      // Fall back to a generic authenticated marker if the token payload is not readable.
    }

    return 'Authenticated';
  }
}
