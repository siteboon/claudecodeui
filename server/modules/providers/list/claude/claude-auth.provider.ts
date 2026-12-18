import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type { IProviderAuth } from '@/shared/interfaces.js';
import type {
  BedrockTarget,
  CliVersionProbe,
  ProviderAuthStatus,
  ProviderAuthSubscriptionOverride,
} from '@/shared/types.js';
import { probeCliVersion, readObjectRecord, readOptionalString, resolveClaudeUserSettingsPath } from '@/shared/utils.js';

type ClaudeCredentialsStatus = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  accountId?: string;
  error?: string;
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
};

/**
 * An API-key style credential found in the env or settings.json, plus the
 * user-facing label the settings UI has always shown for it. The labels are
 * kept verbatim so existing consumers of `email` see no change.
 */
type ClaudeApiKeyCredential = Pick<ProviderAuthSubscriptionOverride, 'variable' | 'source'> & {
  label: string;
};

const hasErrorCode = (error: unknown, code: string): boolean => (
  error instanceof Error && 'code' in error && error.code === code
);

/**
 * Values the Claude Code CLI reads as "on" for a boolean switch such as
 * `CLAUDE_CODE_USE_BEDROCK`, compared after trimming and lower-casing.
 */
const CLI_TRUTHY_VALUES = ['1', 'true', 'yes', 'on'];

export class ClaudeProviderAuth implements IProviderAuth {
  /**
   * Checks whether the Claude Code CLI that chats run is available on this
   * host, and which version it is.
   */
  checkInstalled(): CliVersionProbe {
    const cliPath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
    if (!cliPath) {
      // Windows with no resolvable CLI: the SDK falls back to the binary it
      // bundles, so chats still work. Its version is not this CLI's to report.
      return { installed: true, exitCode: null, version: null };
    }
    return probeCliVersion(cliPath);
  }

  /**
   * Returns Claude installation and credential status using Claude Code's auth priority.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();

    if (!installed) {
      return {
        installed,
        provider: 'claude',
        installedVersion,
        authenticated: false,
        email: null,
        method: null,
        error: 'Claude Code CLI is not installed',
      };
    }

    const credentials = await this.checkCredentials();

    return {
      installed,
      provider: 'claude',
      installedVersion,
      authenticated: credentials.authenticated,
      email: credentials.authenticated ? credentials.email || 'Authenticated' : credentials.email,
      method: credentials.method,
      ...(credentials.authenticated && credentials.accountId ? { accountId: credentials.accountId } : {}),
      error: credentials.authenticated ? undefined : credentials.error || 'Not authenticated',
      ...(credentials.subscriptionOverride ? { subscriptionOverride: credentials.subscriptionOverride } : {}),
    };
  }

  /**
   * Reads Claude settings env values that the CLI can use even when the server process env is empty.
   * The file is the one the CLI reads, under `CLAUDE_CONFIG_DIR` when that is set.
   */
  private async loadSettingsEnv(): Promise<Record<string, unknown>> {
    try {
      const content = await readFile(resolveClaudeUserSettingsPath(), 'utf8');
      const settings = readObjectRecord(JSON.parse(content));
      return readObjectRecord(settings?.env) ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Reads one variable as the CLI sees it. The CLI assigns the settings.json
   * env block over the env it inherits from the server process.
   */
  private readCliEnv(name: string, settingsEnv: Record<string, unknown>): string | undefined {
    return readOptionalString(name in settingsEnv ? settingsEnv[name] : process.env[name]);
  }

  /** Whether `CLAUDE_CODE_USE_BEDROCK` switches the CLI to Amazon Bedrock. */
  private usesBedrock(settingsEnv: Record<string, unknown>): boolean {
    const flag = this.readCliEnv('CLAUDE_CODE_USE_BEDROCK', settingsEnv);
    return Boolean(flag && CLI_TRUTHY_VALUES.includes(flag.toLowerCase()));
  }

  /**
   * Used by the Claude models adapter to list Amazon Bedrock's models: where
   * the CLI sends its Bedrock requests, or null when it is not switched to
   * Bedrock. The CLI calls Bedrock Runtime, which takes inference profile ids.
   *
   * The AWS variables of the settings env block go along as `environment`:
   * the setup wizard can save an access key or a Bedrock API key there, and
   * the CLI sees them over the server's own environment. With
   * `AWS_BEARER_TOKEN_BEDROCK` set the CLI authenticates with that key ahead
   * of every other credential.
   */
  async readBedrockTarget(): Promise<BedrockTarget | null> {
    const settingsEnv = await this.loadSettingsEnv();
    if (!this.usesBedrock(settingsEnv)) {
      return null;
    }

    const profile = this.readCliEnv('AWS_PROFILE', settingsEnv);
    const region = this.readCliEnv('AWS_REGION', settingsEnv) ?? this.readCliEnv('AWS_DEFAULT_REGION', settingsEnv);
    const environment: Record<string, string> = {};
    for (const [name, value] of Object.entries(settingsEnv)) {
      const text = readOptionalString(value);
      if (name.startsWith('AWS_') && text) {
        environment[name] = text;
      }
    }
    return {
      endpoint: 'runtime',
      ...(profile ? { profile } : {}),
      ...(region ? { region } : {}),
      ...(Object.keys(environment).length > 0 ? { environment } : {}),
      ...(this.readCliEnv('AWS_BEARER_TOKEN_BEDROCK', settingsEnv) ? { authentication: 'bearer' as const } : {}),
    };
  }

  /**
   * Returns the status label for an Amazon Bedrock setup, or null when the CLI
   * is not switched to Bedrock. On Bedrock the CLI authenticates with AWS: a
   * Bedrock API key when one is set, the AWS SDK credential chain otherwise.
   * Only the switch is checked here. The AWS credential itself is not resolved.
   */
  private findBedrockLabel(settingsEnv: Record<string, unknown>): string | null {
    if (!this.usesBedrock(settingsEnv)) {
      return null;
    }

    if (this.readCliEnv('AWS_BEARER_TOKEN_BEDROCK', settingsEnv)) {
      return 'Amazon Bedrock, API key';
    }

    const profile = this.readCliEnv('AWS_PROFILE', settingsEnv);
    return profile ? `Amazon Bedrock, AWS profile ${profile}` : 'Amazon Bedrock';
  }

  /**
   * Finds an API-key style credential in the same order Claude Code checks them:
   * process env first (auth token, then API key), then the settings.json env block.
   */
  private findApiKeyCredential(settingsEnv: Record<string, unknown>): ClaudeApiKeyCredential | null {
    if (process.env.ANTHROPIC_AUTH_TOKEN?.trim()) {
      return { variable: 'ANTHROPIC_AUTH_TOKEN', source: 'process_env', label: 'Auth Token' };
    }

    if (process.env.ANTHROPIC_API_KEY?.trim()) {
      return { variable: 'ANTHROPIC_API_KEY', source: 'process_env', label: 'API Key Auth' };
    }

    if (readOptionalString(settingsEnv.ANTHROPIC_API_KEY)) {
      return { variable: 'ANTHROPIC_API_KEY', source: 'settings_file', label: 'API Key Auth' };
    }

    if (readOptionalString(settingsEnv.ANTHROPIC_AUTH_TOKEN)) {
      return { variable: 'ANTHROPIC_AUTH_TOKEN', source: 'settings_file', label: 'Configured via settings.json' };
    }

    return null;
  }

  /**
   * Checks Claude credentials in the same priority order used by Claude Code.
   */
  private async checkCredentials(): Promise<ClaudeCredentialsStatus> {
    const settingsEnv = await this.loadSettingsEnv();

    // The CLI picks its model provider before it reads any Anthropic
    // credential. With Bedrock on, an API key or a `claude /login` session set
    // alongside is unused. No subscription override is reported.
    const bedrockLabel = this.findBedrockLabel(settingsEnv);
    if (bedrockLabel) {
      return { authenticated: true, email: bedrockLabel, method: 'bedrock' };
    }

    const apiKey = this.findApiKeyCredential(settingsEnv);
    if (apiKey) {
      const status: ClaudeCredentialsStatus = { authenticated: true, email: apiKey.label, method: 'api_key' };

      // The key wins, but Claude Code says nothing when it does so while a
      // `claude /login` subscription is also signed in — every request is then
      // billed pay-as-you-go to the key (issue #568). Surface the bypassed
      // login so the settings page can warn about it; an expired or missing
      // login is not being bypassed, so it stays silent.
      const subscription = await this.readCredentialsFile();
      if (subscription.authenticated) {
        status.subscriptionOverride = {
          variable: apiKey.variable,
          source: apiKey.source,
          subscriptionEmail: subscription.email,
        };
      }

      return status;
    }

    if (process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
      return { authenticated: true, email: 'OAuth Token (long-lived)', method: 'environment' };
    }

    if (readOptionalString(settingsEnv.CLAUDE_CODE_OAUTH_TOKEN)) {
      return { authenticated: true, email: 'OAuth Token (long-lived)', method: 'environment' };
    }

    const login = await this.readCredentialsFile();
    if (!login.authenticated) {
      return login;
    }
    const accountId = await this.readLoginAccountId();
    return accountId ? { ...login, accountId } : login;
  }

  /**
   * Reads the id of the account `claude /login` signed in from
   * `~/.claude.json` (`oauthAccount.accountUuid`). `.credentials.json` holds
   * only tokens, so this is what tells two logins apart. Null when the file or
   * the field is missing.
   */
  private async readLoginAccountId(): Promise<string | null> {
    try {
      const content = await readFile(path.join(os.homedir(), '.claude.json'), 'utf8');
      const config = readObjectRecord(JSON.parse(content));
      return readOptionalString(readObjectRecord(config?.oauthAccount)?.accountUuid) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Reads the `claude /login` OAuth session from ~/.claude/.credentials.json and
   * reports whether it is still usable. Shared by the fallback path (when no
   * env credential exists) and by the API-key path (to detect a bypassed login).
   */
  private async readCredentialsFile(): Promise<ClaudeCredentialsStatus> {
    const missingCredentialsError = 'Claude CLI is not authenticated. Run claude /login or configure ANTHROPIC_API_KEY.';

    try {
      const credPath = path.join(os.homedir(), '.claude', '.credentials.json');
      const content = await readFile(credPath, 'utf8');
      const creds = readObjectRecord(JSON.parse(content)) ?? {};
      const oauth = readObjectRecord(creds.claudeAiOauth);
      const accessToken = readOptionalString(oauth?.accessToken);

      if (accessToken) {
        const expiresAt = typeof oauth?.expiresAt === 'number' ? oauth.expiresAt : undefined;
        const email = readOptionalString(creds.email) ?? readOptionalString(creds.user) ?? null;
        if (!expiresAt || Date.now() < expiresAt) {
          return {
            authenticated: true,
            email,
            method: 'credentials_file',
          };
        }

        // `accessToken` is short-lived (hours). Claude Code renews it silently
        // from `refreshToken` on the next CLI invocation, so an expired access
        // token alongside a live refresh token is still a working login. Before
        // this check, a still-signed-in account read as "login has expired"
        // until something else happened to run the CLI — which is why opening
        // the Shell tab and coming back made Settings flip to Connected.
        const refreshToken = readOptionalString(oauth?.refreshToken);
        const refreshTokenExpiresAt = typeof oauth?.refreshTokenExpiresAt === 'number'
          ? oauth.refreshTokenExpiresAt
          : undefined;
        if (refreshToken && (!refreshTokenExpiresAt || Date.now() < refreshTokenExpiresAt)) {
          return {
            authenticated: true,
            email,
            method: 'credentials_file',
          };
        }

        return {
          authenticated: false,
          email: null,
          method: null,
          error: 'Claude login has expired. Run claude /login again.',
        };
      }

      return {
        authenticated: false,
        email: null,
        method: null,
        error: missingCredentialsError,
      };
    } catch (error) {
      let errorMessage = 'Unable to read Claude credentials. Run claude /login again.';

      if (hasErrorCode(error, 'ENOENT')) {
        errorMessage = missingCredentialsError;
      } else if (error instanceof SyntaxError) {
        errorMessage = 'Claude credentials are unreadable. Run claude /login again.';
      }

      return {
        authenticated: false,
        email: null,
        method: null,
        error: errorMessage,
      };
    }
  }
}
