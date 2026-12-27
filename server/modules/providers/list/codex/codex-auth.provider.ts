import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parse } from 'smol-toml';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { createCodexSystemConfigPathResolver, resolveCodexCli } from '@/modules/providers/list/codex/codex-cli.js';
import type { IProviderAuth } from '@/shared/interfaces.js';
import type { BedrockTarget, CliVersionProbe, ProviderAuthStatus } from '@/shared/types.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/**
 * Codex's built-in model providers that authenticate with AWS:
 * `amazon-bedrock` calls Bedrock Mantle, `amazon-bedrock-runtime` calls
 * Bedrock Runtime.
 */
const CODEX_BEDROCK_PROVIDERS = ['amazon-bedrock', 'amazon-bedrock-runtime'];

const resolveSystemConfigPath = createCodexSystemConfigPathResolver(process.platform, codexAppServer.readSystemConfigPath);

/** The Codex provider uses this adapter for status and its models adapter reads the same config layers. */
export class CodexProviderAuth implements IProviderAuth {
  constructor(private readonly systemConfigPath: string | (() => Promise<string>) = resolveSystemConfigPath) {}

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
    const cli = { provider: 'codex' as const, installed, installedVersion };
    try {
      const label = await this.findBedrockLabel();
      if (label) {
        return { ...cli, authenticated: false, configurationStatus: 'configured', email: label, method: 'bedrock' };
      }
    } catch (error) {
      // The CLI probe still applies. The config lookup determines whether OpenAI credentials apply.
      return {
        ...cli,
        authenticated: false,
        configurationStatus: 'unknown',
        email: null,
        method: null,
        error: error instanceof Error ? error.message : 'Failed to read Codex configuration',
      };
    }
    return { ...cli, ...await this.readOpenAiCredentials() };
  }

  /**
   * The directory the CLI keeps `config.toml` and `auth.json` in: `CODEX_HOME`
   * when it is set, `~/.codex` otherwise. The server passes its environment
   * to the CLI.
   */
  private resolveCodexHome(): string {
    return readOptionalString(process.env.CODEX_HOME) ?? path.join(os.homedir(), '.codex');
  }

  /** Missing layers are optional. The user layer also retains its historical fallback on read or parse errors. */
  private async loadConfig(configPath: string, layer: 'user' | 'system'): Promise<Record<string, unknown>> {
    try {
      // Codex accepts TOML 1.1 and a leading UTF-8 byte order mark.
      const contents = await readFile(configPath, 'utf8');
      return readObjectRecord(parse(contents.replace(/^\uFEFF/, ''), { integersAsBigInt: 'asNeeded' })) ?? {};
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (layer === 'user' || code === 'ENOENT') {
        return {};
      }
      // TOML parser messages include source lines that may contain credentials.
      throw new Error(`Could not load Codex system configuration at ${configPath} (${code ?? 'invalid TOML'}).`);
    }
  }

  private async readConfigLayers() {
    const systemPath = typeof this.systemConfigPath === 'string' ? this.systemConfigPath : await this.systemConfigPath();
    return Promise.all([
      this.loadConfig(path.join(this.resolveCodexHome(), 'config.toml'), 'user'),
      this.loadConfig(systemPath, 'system'),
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
   * A credential command in the selected provider table identifies a CLI-only catalog.
   */
  async readBedrockTarget(): Promise<BedrockTarget | null> {
    const [user, system] = await this.readConfigLayers();
    const providerId = readOptionalString(user.model_provider ?? system.model_provider);
    if (!providerId || !CODEX_BEDROCK_PROVIDERS.includes(providerId)) {
      return null;
    }

    // Codex merges provider tables recursively. Each user setting overrides
    // its system counterpart independently, including after a Runtime migration.
    const [userSettings, systemSettings] = [user, system].map((config) => {
      const provider = readObjectRecord(readObjectRecord(config.model_providers)?.[providerId]);
      const aws = readObjectRecord(provider?.aws);
      return {
        profile: aws?.profile,
        region: aws?.region,
        authCommand: readObjectRecord(provider?.auth)?.command,
        exportCommand: readObjectRecord(aws?.credential_export)?.command,
      };
    });
    const region = readOptionalString(userSettings.region ?? systemSettings.region);
    const target: BedrockTarget = {
      endpoint: providerId === 'amazon-bedrock' ? 'mantle' : 'runtime',
      ...(region ? { region } : {}),
    };
    if (readOptionalString(userSettings.authCommand ?? systemSettings.authCommand)
      || readOptionalString(userSettings.exportCommand ?? systemSettings.exportCommand)) {
      return { ...target, authentication: 'command' };
    }
    const profile = readOptionalString(userSettings.profile ?? systemSettings.profile);
    if (profile) return { ...target, profile };
    if (readOptionalString(process.env.AWS_BEARER_TOKEN_BEDROCK)) return { ...target, authentication: 'bearer' };
    return target;
  }

  /**
   * Returns the status label for an Amazon Bedrock setup, or null when
   * config.toml selects another model provider. On Bedrock the CLI
   * authenticates with AWS, and the label names the credential in the order
   * the CLI picks it: a credential command, then `aws.profile`, then a
   * Bedrock API key, then the AWS SDK credential chain with `AWS_PROFILE`.
   * Only the provider is checked here. The AWS credential itself is not resolved.
   */
  private async findBedrockLabel(): Promise<string | null> {
    const target = await this.readBedrockTarget();
    if (!target) {
      return null;
    }

    if (target.authentication === 'command') {
      return 'Amazon Bedrock, credential command';
    }

    if (target.profile) {
      return `Amazon Bedrock, AWS profile ${target.profile}`;
    }

    if (target.authentication === 'bearer') {
      return 'Amazon Bedrock, API key';
    }

    const envProfile = readOptionalString(process.env.AWS_PROFILE);
    return envProfile ? `Amazon Bedrock, AWS profile ${envProfile}` : 'Amazon Bedrock';
  }

  /** Reads auth.json once the effective model provider has been resolved. */
  private async readOpenAiCredentials(): Promise<Pick<ProviderAuthStatus, 'authenticated' | 'email' | 'method' | 'error'>> {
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
