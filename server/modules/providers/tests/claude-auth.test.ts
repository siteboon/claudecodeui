import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeProviderAuth } from '@/modules/providers/list/claude/claude-auth.provider.js';
import type { ProviderAuthStatus, ProviderAuthSubscriptionOverride } from '@/shared/types.js';

// checkCredentials() is private, but unlike getStatus() it never shells out to the
// `claude` CLI — it only reads env vars and ~/.claude files. Calling it directly
// (TypeScript's `private` has no runtime effect) tests the priority order without
// depending on `claude` being installed in the test environment.
type CheckCredentialsResult = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
};

const checkCredentials = (auth: ClaudeProviderAuth): Promise<CheckCredentialsResult> =>
  (auth as unknown as { checkCredentials: () => Promise<CheckCredentialsResult> }).checkCredentials();

// getStatus() is the public API the route serves, but it first shells out to
// `claude --version`. Stubbing checkInstalled() lets the test cover the mapping
// from checkCredentials() to the wire shape without the CLI.
const getStatusWithCliInstalled = (auth: ClaudeProviderAuth): Promise<ProviderAuthStatus> => {
  auth.checkInstalled = () => ({ installed: true, exitCode: 0, version: '2.1.0' });
  return auth.getStatus();
};

const validSubscriptionCredentials = (email?: string) => ({
  claudeAiOauth: {
    accessToken: 'valid-token',
    refreshToken: 'live-refresh-token',
    expiresAt: Date.now() + 60 * 60 * 1000,
  },
  ...(email ? { email } : {}),
});

// The Bedrock and AWS variables are cleared per test as well. A shell that runs
// Claude Code on Bedrock exports them. They outrank every other credential.
const ENV_KEYS = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'AWS_PROFILE',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
] as const;

const withEnv = async (
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  fn: () => Promise<void>,
) => {
  const original: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
  for (const key of ENV_KEYS) {
    original[key] = process.env[key];
    const value = overrides[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
  }
};

/**
 * Points the home directory at a temp directory: `HOME` on POSIX and
 * `USERPROFILE` on Windows, which `os.homedir()` reads. `CLAUDE_CONFIG_DIR`
 * is cleared, and a test that needs it sets it.
 */
const withTempHome = async (fn: (homeDir: string) => Promise<void>) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'claude-auth-test-'));
  const homeKeys = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const;
  const original = Object.fromEntries(homeKeys.map((key) => [key, process.env[key]]));
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    await fn(homeDir);
  } finally {
    for (const key of homeKeys) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
    await rm(homeDir, { recursive: true, force: true });
  }
};

const writeCredentialsFile = async (homeDir: string, body: unknown) => {
  const claudeDir = path.join(homeDir, '.claude');
  await mkdir(claudeDir, { recursive: true });
  await writeFile(path.join(claudeDir, '.credentials.json'), JSON.stringify(body));
};

const writeSettingsFile = async (homeDir: string, env: Record<string, string>) => {
  const claudeDir = path.join(homeDir, '.claude');
  await mkdir(claudeDir, { recursive: true });
  await writeFile(path.join(claudeDir, 'settings.json'), JSON.stringify({ env }));
};

test('checkCredentials: CLAUDE_CODE_OAUTH_TOKEN set is authenticated via environment, even with a stale credentials file', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: { accessToken: 'stale-token', expiresAt: 1_000_000_000_000 }, // long expired
    });

    await withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'environment');
    });
  });
});

test('checkCredentials: CLAUDE_CODE_OAUTH_TOKEN configured via settings.json env block is authenticated via environment', async () => {
  await withTempHome(async (homeDir) => {
    await writeSettingsFile(homeDir, { CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token-from-settings' });
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: { accessToken: 'stale-token', expiresAt: 1_000_000_000_000 }, // long expired
    });

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'environment');
    });
  });
});

test('checkCredentials: no CLAUDE_CODE_OAUTH_TOKEN, valid credentials file falls back to credentials_file', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: { accessToken: 'valid-token', expiresAt: Date.now() + 60 * 60 * 1000 },
      email: 'someone@example.com',
    });

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'credentials_file');
      assert.equal(status.email, 'someone@example.com');
    });
  });
});

test('checkCredentials: no CLAUDE_CODE_OAUTH_TOKEN, expired credentials file reports not authenticated', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: { accessToken: 'stale-token', expiresAt: 1_000_000_000_000 },
    });

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, false);
      assert.match(status.error ?? '', /expired/i);
    });
  });
});

test('checkCredentials: expired access token with a live refresh token is still authenticated', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: {
        accessToken: 'stale-token',
        refreshToken: 'live-refresh-token',
        expiresAt: 1_000_000_000_000,
        refreshTokenExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      },
      email: 'someone@example.com',
    });

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'credentials_file');
      assert.equal(status.email, 'someone@example.com');
    });
  });
});

test('checkCredentials: expired access token with a refresh token that has no recorded expiry is authenticated', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: {
        accessToken: 'stale-token',
        refreshToken: 'live-refresh-token',
        expiresAt: 1_000_000_000_000,
      },
    });

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'credentials_file');
    });
  });
});

test('checkCredentials: expired access token with an expired refresh token reports not authenticated', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: {
        accessToken: 'stale-token',
        refreshToken: 'stale-refresh-token',
        expiresAt: 1_000_000_000_000,
        refreshTokenExpiresAt: 1_000_000_000_000,
      },
    });

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, false);
      assert.match(status.error ?? '', /expired/i);
    });
  });
});

test('checkCredentials: ANTHROPIC_API_KEY takes precedence over CLAUDE_CODE_OAUTH_TOKEN', async () => {
  await withTempHome(async () => {
    await withEnv(
      { ANTHROPIC_API_KEY: 'test-api-key', CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token' },
      async () => {
        const status = await checkCredentials(new ClaudeProviderAuth());
        assert.equal(status.authenticated, true);
        assert.equal(status.method, 'api_key');
      },
    );
  });
});

// Issue #568: Claude Code silently prefers ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN
// over the `claude /login` subscription, billing every request to the key. The
// status must say so — and only when a usable login is really being bypassed.

test('checkCredentials: ANTHROPIC_API_KEY in the process env alongside a valid subscription login reports the override', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, validSubscriptionCredentials('someone@example.com'));

    await withEnv({ ANTHROPIC_API_KEY: 'test-api-key' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      // The existing fields are untouched: the key still wins and keeps its label.
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'api_key');
      assert.equal(status.email, 'API Key Auth');
      assert.deepEqual(status.subscriptionOverride, {
        variable: 'ANTHROPIC_API_KEY',
        source: 'process_env',
        subscriptionEmail: 'someone@example.com',
      });
    });
  });
});

test('checkCredentials: ANTHROPIC_AUTH_TOKEN in the process env alongside a valid subscription login names the auth token', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, validSubscriptionCredentials());

    await withEnv({ ANTHROPIC_AUTH_TOKEN: 'test-auth-token', ANTHROPIC_API_KEY: 'test-api-key' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.method, 'api_key');
      assert.equal(status.email, 'Auth Token');
      assert.deepEqual(status.subscriptionOverride, {
        variable: 'ANTHROPIC_AUTH_TOKEN',
        source: 'process_env',
        subscriptionEmail: null,
      });
    });
  });
});

test('checkCredentials: ANTHROPIC_API_KEY in settings.json env alongside a valid subscription login points at settings.json', async () => {
  await withTempHome(async (homeDir) => {
    await writeSettingsFile(homeDir, { ANTHROPIC_API_KEY: 'test-api-key-from-settings' });
    await writeCredentialsFile(homeDir, validSubscriptionCredentials('someone@example.com'));

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.method, 'api_key');
      assert.equal(status.email, 'API Key Auth');
      assert.deepEqual(status.subscriptionOverride, {
        variable: 'ANTHROPIC_API_KEY',
        source: 'settings_file',
        subscriptionEmail: 'someone@example.com',
      });
    });
  });
});

test('checkCredentials: ANTHROPIC_API_KEY with no credentials file reports no override', async () => {
  await withTempHome(async () => {
    await withEnv({ ANTHROPIC_API_KEY: 'test-api-key' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'api_key');
      assert.equal(status.subscriptionOverride, undefined);
    });
  });
});

test('checkCredentials: ANTHROPIC_API_KEY with an expired subscription login reports no override', async () => {
  await withTempHome(async (homeDir) => {
    // Nothing usable is being bypassed here, so warning would only confuse.
    await writeCredentialsFile(homeDir, {
      claudeAiOauth: {
        accessToken: 'stale-token',
        refreshToken: 'stale-refresh-token',
        expiresAt: 1_000_000_000_000,
        refreshTokenExpiresAt: 1_000_000_000_000,
      },
    });

    await withEnv({ ANTHROPIC_API_KEY: 'test-api-key' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'api_key');
      assert.equal(status.subscriptionOverride, undefined);
    });
  });
});

test('checkCredentials: a valid subscription login with no API key reports credentials_file and no override', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, validSubscriptionCredentials('someone@example.com'));

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'credentials_file');
      assert.equal(status.email, 'someone@example.com');
      assert.equal(status.subscriptionOverride, undefined);
    });
  });
});

// With CLAUDE_CODE_USE_BEDROCK on, Claude Code authenticates with AWS and reads
// no Anthropic credential. A Bedrock host has no `claude /login` session. The
// status reports connected.

test('checkCredentials: CLAUDE_CODE_USE_BEDROCK in settings.json env with AWS_PROFILE is authenticated via bedrock and names the profile', async () => {
  await withTempHome(async (homeDir) => {
    await writeSettingsFile(homeDir, { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'example-profile' });

    await withEnv({}, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
      assert.equal(status.error, undefined);
    });
  });
});

test('checkCredentials: CLAUDE_CODE_USE_BEDROCK in the process env with no named AWS credential reports plain Amazon Bedrock', async () => {
  await withTempHome(async () => {
    await withEnv({ CLAUDE_CODE_USE_BEDROCK: 'true' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock');
    });
  });
});

test('checkCredentials: AWS_BEARER_TOKEN_BEDROCK is named ahead of AWS_PROFILE', async () => {
  await withTempHome(async () => {
    await withEnv(
      { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'example-profile', AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock-key' },
      async () => {
        const status = await checkCredentials(new ClaudeProviderAuth());
        assert.equal(status.method, 'bedrock');
        assert.equal(status.email, 'Amazon Bedrock, API key');
      },
    );
  });
});

test('checkCredentials: Bedrock outranks ANTHROPIC_API_KEY and reports no subscription override', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, validSubscriptionCredentials('someone@example.com'));

    await withEnv({ CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_API_KEY: 'test-api-key' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'bedrock');
      assert.equal(status.subscriptionOverride, undefined);
    });
  });
});

test('checkCredentials: a falsy CLAUDE_CODE_USE_BEDROCK leaves the Anthropic credential checks in charge', async () => {
  await withTempHome(async () => {
    await withEnv({ CLAUDE_CODE_USE_BEDROCK: '0', AWS_PROFILE: 'example-profile' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, false);
      assert.equal(status.method, null);
    });
  });
});

test('checkCredentials: CLAUDE_CODE_USE_BEDROCK in settings.json env overrides the process env', async () => {
  await withTempHome(async (homeDir) => {
    // The CLI assigns the settings.json env block over the env it inherits.
    await writeSettingsFile(homeDir, { CLAUDE_CODE_USE_BEDROCK: '0' });

    await withEnv({ CLAUDE_CODE_USE_BEDROCK: '1' }, async () => {
      const status = await checkCredentials(new ClaudeProviderAuth());
      assert.equal(status.authenticated, false);
      assert.equal(status.method, null);
    });
  });
});

test('getStatus: passes the subscription override through to the wire shape, and omits the key when there is none', async () => {
  await withTempHome(async (homeDir) => {
    await writeCredentialsFile(homeDir, validSubscriptionCredentials('someone@example.com'));

    await withEnv({ ANTHROPIC_API_KEY: 'test-api-key' }, async () => {
      const status = await getStatusWithCliInstalled(new ClaudeProviderAuth());
      assert.equal(status.installed, true);
      assert.equal(status.provider, 'claude');
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'api_key');
      assert.equal(status.email, 'API Key Auth');
      assert.deepEqual(status.subscriptionOverride, {
        variable: 'ANTHROPIC_API_KEY',
        source: 'process_env',
        subscriptionEmail: 'someone@example.com',
      });
    });

    await withEnv({}, async () => {
      const status = await getStatusWithCliInstalled(new ClaudeProviderAuth());
      assert.equal(status.method, 'credentials_file');
      // Omitted, not null: existing JSON consumers see exactly the old payload.
      assert.equal('subscriptionOverride' in status, false);
    });
  });
});

// The models adapter lists Amazon Bedrock's models for the profile and Region
// the CLI itself uses.
test('readBedrockTarget: names the profile and Region of the settings.json env block, which outranks the process env', async () => {
  await withTempHome(async (homeDir) => {
    await writeSettingsFile(homeDir, {
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_PROFILE: 'example-profile',
      AWS_REGION: 'us-east-1',
    });

    await withEnv({ AWS_PROFILE: 'other-profile', AWS_REGION: 'us-west-2' }, async () => {
      assert.deepEqual(await new ClaudeProviderAuth().readBedrockTarget(), {
        endpoint: 'runtime',
        profile: 'example-profile',
        region: 'us-east-1',
        environment: { AWS_PROFILE: 'example-profile', AWS_REGION: 'us-east-1' },
      });
    });
  });
});

test('readBedrockTarget: hands on the AWS keys of the settings.json env block, which the setup wizard can save there', async () => {
  await withTempHome(async (homeDir) => {
    await writeSettingsFile(homeDir, {
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'example-secret',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'us.anthropic.claude-opus-5-5',
    });

    await withEnv({}, async () => {
      assert.deepEqual(await new ClaudeProviderAuth().readBedrockTarget(), {
        endpoint: 'runtime',
        environment: { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'example-secret' },
      });
    });
  });
});

test('readBedrockTarget: a Bedrock API key in the settings.json env block or the process env selects bearer authentication', async () => {
  await withTempHome(async (homeDir) => {
    await writeSettingsFile(homeDir, { CLAUDE_CODE_USE_BEDROCK: '1', AWS_BEARER_TOKEN_BEDROCK: 'example-api-key' });
    await withEnv({}, async () => {
      assert.deepEqual(await new ClaudeProviderAuth().readBedrockTarget(), {
        endpoint: 'runtime',
        environment: { AWS_BEARER_TOKEN_BEDROCK: 'example-api-key' },
        authentication: 'bearer',
      });
    });

    await writeSettingsFile(homeDir, { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'example-profile' });
    await withEnv({ AWS_BEARER_TOKEN_BEDROCK: 'example-api-key' }, async () => {
      const target = await new ClaudeProviderAuth().readBedrockTarget();
      assert.equal(target?.authentication, 'bearer');
      assert.equal(target?.profile, 'example-profile');
    });
  });
});

test('readBedrockTarget: reads settings.json from CLAUDE_CONFIG_DIR when it is set, as the CLI does', async () => {
  await withTempHome(async (homeDir) => {
    const configDir = path.join(homeDir, 'claude-config');
    await mkdir(configDir, { recursive: true });
    await writeFile(
      path.join(configDir, 'settings.json'),
      JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'config-dir-profile' } }),
    );

    await withEnv({}, async () => {
      assert.equal(await new ClaudeProviderAuth().readBedrockTarget(), null);
      process.env.CLAUDE_CONFIG_DIR = configDir;
      assert.equal((await new ClaudeProviderAuth().readBedrockTarget())?.profile, 'config-dir-profile');
    });
  });
});

test('readBedrockTarget: falls back to AWS_DEFAULT_REGION, and leaves out what nothing names', async () => {
  await withTempHome(async () => {
    await withEnv({ CLAUDE_CODE_USE_BEDROCK: 'true', AWS_DEFAULT_REGION: 'eu-west-1' }, async () => {
      assert.deepEqual(await new ClaudeProviderAuth().readBedrockTarget(), { endpoint: 'runtime', region: 'eu-west-1' });
    });

    await withEnv({ CLAUDE_CODE_USE_BEDROCK: 'true' }, async () => {
      assert.deepEqual(await new ClaudeProviderAuth().readBedrockTarget(), { endpoint: 'runtime' });
    });
  });
});

test('readBedrockTarget: is null while the CLI is not switched to Bedrock', async () => {
  await withTempHome(async () => {
    await withEnv({ AWS_PROFILE: 'example-profile', AWS_REGION: 'us-east-1' }, async () => {
      assert.equal(await new ClaudeProviderAuth().readBedrockTarget(), null);
    });
  });
});

test('getStatus: reports the claude /login account id from ~/.claude.json, and omits it when unknown', async () => {
  await withTempHome(async (homeDir) => {
    // `.credentials.json` holds tokens only, so the email falls back to the placeholder.
    await writeCredentialsFile(homeDir, validSubscriptionCredentials());

    await withEnv({}, async () => {
      const unknown = await getStatusWithCliInstalled(new ClaudeProviderAuth());
      assert.equal(unknown.email, 'Authenticated');
      assert.equal('accountId' in unknown, false);

      await writeFile(path.join(homeDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'account-b' } }));
      const known = await getStatusWithCliInstalled(new ClaudeProviderAuth());
      assert.equal(known.email, 'Authenticated');
      assert.equal(known.accountId, 'account-b');
    });

    // An API key wins over the login, so the login's account is not the one in use.
    await withEnv({ ANTHROPIC_API_KEY: 'test-api-key' }, async () => {
      const apiKey = await getStatusWithCliInstalled(new ClaudeProviderAuth());
      assert.equal('accountId' in apiKey, false);
    });
  });
});
