import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import type { ProviderAuthStatus } from '@/shared/types.js';

// Keep machine-wide settings under the same temporary home as each fixture.
const createAuth = () => new CodexProviderAuth(path.join(os.homedir(), 'system-config.toml'));

// checkCredentials() is private. It reads env vars and ~/.codex files only and
// never runs the `codex` CLI. Calling it directly (TypeScript's `private` has
// no runtime effect) tests the credential order on a host with no Codex install.
type CheckCredentialsResult = {
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
};

const checkCredentials = (auth: CodexProviderAuth): Promise<CheckCredentialsResult> =>
  (auth as unknown as { checkCredentials: () => Promise<CheckCredentialsResult> }).checkCredentials();

// getStatus() is the public API the route serves, and it first runs
// `codex --version`. Stubbing checkInstalled() covers the mapping from
// checkCredentials() to the wire shape without the CLI.
const getStatusWithCliInstalled = (auth: CodexProviderAuth): Promise<ProviderAuthStatus> => {
  auth.checkInstalled = () => ({ installed: true, exitCode: 0, version: '0.173.0' });
  return auth.getStatus();
};

// The AWS variables are cleared per test. A shell that runs an agent on
// Bedrock exports them.
const ENV_KEYS = ['AWS_PROFILE', 'AWS_BEARER_TOKEN_BEDROCK'] as const;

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
 * `USERPROFILE` on Windows, which `os.homedir()` reads. `CODEX_HOME` is
 * cleared, and a test that needs it sets it.
 */
const withTempHome = async (fn: (homeDir: string) => Promise<void>) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'codex-auth-test-'));
  const homeKeys = ['HOME', 'USERPROFILE', 'CODEX_HOME'] as const;
  const original = Object.fromEntries(homeKeys.map((key) => [key, process.env[key]]));
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  delete process.env.CODEX_HOME;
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

const writeCodexFile = async (homeDir: string, name: string, body: string) => {
  const codexDir = path.join(homeDir, '.codex');
  await mkdir(codexDir, { recursive: true });
  await writeFile(path.join(codexDir, name), body);
};

const bedrockConfig = (providerId: string, profile?: string) => [
  `model_provider = "${providerId}"`,
  '',
  `[model_providers.${providerId}.aws]`,
  ...(profile ? [`profile = "${profile}"`] : []),
  'region = "us-east-1"',
  '',
].join('\n');

const chatGptLogin = JSON.stringify({ tokens: { access_token: 'test-access-token' } });

// With an Amazon Bedrock model provider in config.toml, Codex authenticates
// with AWS and reads no OpenAI credential. A Bedrock host has no auth.json.

test('checkCredentials: amazon-bedrock with aws.profile in config.toml is authenticated via bedrock and names the profile', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));

    await withEnv({}, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

test('checkCredentials: amazon-bedrock-runtime reads aws.profile from its own provider table', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock-runtime', 'example-profile'));

    await withEnv({}, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

test('checkCredentials: aws.profile in config.toml is named ahead of AWS_BEARER_TOKEN_BEDROCK and AWS_PROFILE', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));

    await withEnv({ AWS_PROFILE: 'other-profile', AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock-key' }, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

test('checkCredentials: AWS_BEARER_TOKEN_BEDROCK is named ahead of AWS_PROFILE when config.toml has no aws.profile', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock'));

    await withEnv({ AWS_PROFILE: 'example-profile', AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock-key' }, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, API key');
    });
  });
});

test('checkCredentials: Bedrock with no aws.profile names AWS_PROFILE, and reports plain Amazon Bedrock with no named AWS credential', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "amazon-bedrock"\n');

    await withEnv({ AWS_PROFILE: 'example-profile' }, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });

    await withEnv({}, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock');
    });
  });
});

test('checkCredentials: Bedrock outranks a ChatGPT login in auth.json', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));
    await writeCodexFile(homeDir, 'auth.json', chatGptLogin);

    await withEnv({}, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

test('checkCredentials: another model provider leaves auth.json in charge', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "openai"\nmodel = "gpt-6-sol"\n');

    await withEnv({ AWS_PROFILE: 'example-profile' }, async () => {
      const missing = await checkCredentials(createAuth());
      assert.equal(missing.authenticated, false);
      assert.equal(missing.method, null);
      assert.equal(missing.error, 'Codex not configured');

      await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
      const loggedIn = await checkCredentials(createAuth());
      assert.equal(loggedIn.authenticated, true);
      assert.equal(loggedIn.method, 'credentials_file');
    });
  });
});

test('checkCredentials: an unreadable config.toml leaves auth.json in charge', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "amazon-bedrock\n');
    await writeCodexFile(homeDir, 'auth.json', JSON.stringify({ OPENAI_API_KEY: 'test-api-key' }));

    await withEnv({}, async () => {
      const status = await checkCredentials(createAuth());
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'api_key');
    });
  });
});

test('getStatus: a Bedrock setup is served as authenticated with the label as email and no error', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));

    await withEnv({}, async () => {
      const status = await getStatusWithCliInstalled(createAuth());
      assert.equal(status.provider, 'codex');
      assert.equal(status.installed, true);
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
      assert.equal(status.error, undefined);
    });
  });
});

// The models adapter lists Amazon Bedrock's models for the endpoint, profile
// and Region config.toml gives the CLI.
test('readBedrockTarget: amazon-bedrock is the Mantle endpoint, with the aws settings of its provider table', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));

    await withEnv({ AWS_PROFILE: 'other-profile' }, async () => {
      assert.deepEqual(await createAuth().readBedrockTarget(), {
        endpoint: 'mantle',
        profile: 'example-profile',
        region: 'us-east-1',
      });
    });
  });
});

test('readBedrockTarget: amazon-bedrock-runtime is the Runtime endpoint, and unset aws settings are left out', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "amazon-bedrock-runtime"\n');

    await withEnv({}, async () => {
      assert.deepEqual(await createAuth().readBedrockTarget(), { endpoint: 'runtime' });
    });
  });
});

test('readBedrockTarget: Refresh uses the system Runtime settings unless the user overrides individual keys', async () => {
  await withTempHome(async (homeDir) => {
    const system = 'model = "us.openai.gpt-6-astra"\n' + bedrockConfig('amazon-bedrock-runtime', 'system-profile');
    await writeFile(path.join(homeDir, 'system-config.toml'), system);
    await writeCodexFile(homeDir, 'config.toml', [
      '[model_providers.amazon-bedrock-runtime.aws]',
      'region = "us-west-2"',
    ].join('\n'));
    await withEnv({ AWS_BEARER_TOKEN_BEDROCK: 'example-api-key' }, async () => {
      const auth = createAuth();
      assert.deepEqual(await auth.readBedrockTarget(), { endpoint: 'runtime', profile: 'system-profile', region: 'us-west-2' });
      assert.equal(await auth.readConfiguredModel(), 'us.openai.gpt-6-astra');

      await writeCodexFile(homeDir, 'config.toml', 'model_provider = "openai"\nmodel = "gpt-6-sol"\n');
      assert.equal(await auth.readBedrockTarget(), null);
      assert.equal(await auth.readConfiguredModel(), 'gpt-6-sol');
    });
  });
});

test('a Windows service cannot redirect the Codex system config through the ProgramData environment variable', {
  skip: process.platform !== 'win32',
}, async () => {
  await withTempHome(async (homeDir) => {
    const override = path.join(homeDir, 'redirected');
    const directory = path.join(override, 'OpenAI', 'Codex');
    const overrideProfile = path.basename(homeDir);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'config.toml'), bedrockConfig('amazon-bedrock-runtime', overrideProfile));
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "amazon-bedrock-runtime"\n');
    const previous = process.env.ProgramData;
    process.env.ProgramData = override;
    try {
      const target = await new CodexProviderAuth().readBedrockTarget();
      assert.equal(target?.endpoint, 'runtime');
      assert.notEqual(target.profile, overrideProfile);
    } finally {
      if (previous === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = previous;
    }
  });
});

test('readBedrockTarget: is null for another model provider and with no config.toml', async () => {
  await withTempHome(async (homeDir) => {
    await withEnv({}, async () => {
      assert.equal(await createAuth().readBedrockTarget(), null);

      await writeCodexFile(homeDir, 'config.toml', 'model_provider = "openai"\n');
      assert.equal(await createAuth().readBedrockTarget(), null);
    });
  });
});

test('readBedrockTarget: a Bedrock API key selects bearer authentication only while config.toml names no aws.profile', async () => {
  await withTempHome(async (homeDir) => {
    await withEnv({ AWS_BEARER_TOKEN_BEDROCK: 'example-api-key' }, async () => {
      await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock'));
      assert.deepEqual(await createAuth().readBedrockTarget(), {
        endpoint: 'mantle',
        region: 'us-east-1',
        authentication: 'bearer',
      });

      await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));
      assert.equal((await createAuth().readBedrockTarget())?.authentication, undefined);
    });
  });
});

test('readBedrockTarget: reads config.toml from CODEX_HOME when it is set, as the CLI does', async () => {
  await withTempHome(async (homeDir) => {
    // ~/.codex selects Bedrock, the CODEX_HOME the CLI runs with selects OpenAI.
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));
    const codexHome = path.join(homeDir, 'codex-home');
    await mkdir(codexHome, { recursive: true });
    await writeFile(path.join(codexHome, 'config.toml'), 'model_provider = "openai"\n');

    await withEnv({}, async () => {
      assert.equal((await createAuth().readBedrockTarget())?.endpoint, 'mantle');
      process.env.CODEX_HOME = codexHome;
      assert.equal(await createAuth().readBedrockTarget(), null);
    });
  });
});

test('checkCredentials: reads auth.json from the same CODEX_HOME as config.toml', async () => {
  await withTempHome(async (homeDir) => {
    // ~/.codex holds a ChatGPT login; the CODEX_HOME the CLI runs with has none.
    await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
    const codexHome = path.join(homeDir, 'codex-home');
    await mkdir(codexHome, { recursive: true });
    await writeFile(path.join(codexHome, 'config.toml'), 'model_provider = "openai"\n');

    await withEnv({}, async () => {
      assert.equal((await checkCredentials(createAuth())).authenticated, true);

      process.env.CODEX_HOME = codexHome;
      const unconfigured = await checkCredentials(createAuth());
      assert.equal(unconfigured.authenticated, false);
      assert.equal(unconfigured.error, 'Codex not configured');

      await writeFile(path.join(codexHome, 'auth.json'), chatGptLogin);
      assert.equal((await checkCredentials(createAuth())).authenticated, true);
    });
  });
});
