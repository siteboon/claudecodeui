import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CodexProviderAuth } from '@/modules/providers/list/codex/codex-auth.provider.js';
import type { ProviderAuthStatus } from '@/shared/types.js';

// Keep machine-wide settings under the same temporary home as each fixture.
const createAuth = () => new CodexProviderAuth(path.join(os.homedir(), 'system-config.toml'));

// The route and installation checks use getStatus(). Stub only the local CLI version probe.
const getStatus = (auth = createAuth()): Promise<ProviderAuthStatus> => {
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

test('getStatus: amazon-bedrock with aws.profile in config.toml is configured and names the profile', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));

    await withEnv({}, async () => {
      const status = await getStatus();
      assert.equal(status.authenticated, false);
      assert.equal(status.configurationStatus, 'configured');
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

test('getStatus: amazon-bedrock-runtime reads aws.profile from its own provider table', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock-runtime', 'example-profile'));

    await withEnv({}, async () => {
      const status = await getStatus();
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

for (const table of ['auth', 'aws.credential_export']) {
  test(`Runtime ${table}.command is the credential source for status and discovery`, async () => {
    await withTempHome(async (homeDir) => {
      const providerTable = `model_providers.amazon-bedrock-runtime.${table}`;
      await writeFile(path.join(homeDir, 'system-config.toml'), [
        'model_provider = "amazon-bedrock-runtime"',
        `[${providerTable}]`,
        'command = "private-helper"',
      ].join('\n'));
      await writeCodexFile(homeDir, 'config.toml', [
        `[${providerTable}]`,
        'args = ["private-argument"]',
      ].join('\n'));
      await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
      await withEnv({ AWS_PROFILE: 'unrelated' }, async () => {
        const auth = createAuth();
        assert.deepEqual(await auth.readBedrockTarget(), {
          endpoint: 'runtime', authentication: 'command',
        });
        const status = await getStatus(auth);
        assert.equal(status.email, 'Amazon Bedrock, credential command');
        assert.equal(status.configurationStatus, 'configured');
        assert.equal(status.authenticated, false);
        assert.equal(status.method, 'bedrock');

        process.env.AWS_BEARER_TOKEN_BEDROCK = 'example-api-key';
        assert.deepEqual(await getStatus(auth), status);
        await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'mantle-profile'));
        assert.equal((await getStatus(auth)).email, 'Amazon Bedrock, AWS profile mantle-profile');
      });
    });
  });
}

test('getStatus: aws.profile in config.toml is named ahead of AWS_BEARER_TOKEN_BEDROCK and AWS_PROFILE', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));

    await withEnv({ AWS_PROFILE: 'other-profile', AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock-key' }, async () => {
      const status = await getStatus();
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

test('getStatus: AWS_BEARER_TOKEN_BEDROCK is named ahead of AWS_PROFILE when config.toml has no aws.profile', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock'));

    await withEnv({ AWS_PROFILE: 'example-profile', AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock-key' }, async () => {
      const status = await getStatus();
      assert.equal(status.authenticated, false);
      assert.equal(status.configurationStatus, 'configured');
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, API key');
    });
  });
});

test('getStatus: Bedrock with no aws.profile names AWS_PROFILE, and reports plain Amazon Bedrock with no named AWS credential', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "amazon-bedrock"\n');

    await withEnv({ AWS_PROFILE: 'example-profile' }, async () => {
      const status = await getStatus();
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });

    await withEnv({}, async () => {
      const status = await getStatus();
      assert.equal(status.authenticated, false);
      assert.equal(status.configurationStatus, 'configured');
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock');
    });
  });
});

test('getStatus: Bedrock outranks a ChatGPT login in auth.json', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', bedrockConfig('amazon-bedrock', 'example-profile'));
    await writeCodexFile(homeDir, 'auth.json', chatGptLogin);

    await withEnv({}, async () => {
      const status = await getStatus();
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock, AWS profile example-profile');
    });
  });
});

test('getStatus: another model provider leaves auth.json in charge', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "openai"\nmodel = "gpt-6-sol"\n');

    await withEnv({ AWS_PROFILE: 'example-profile' }, async () => {
      const missing = await getStatus();
      assert.equal(missing.authenticated, false);
      assert.equal(missing.configurationStatus, undefined);
      assert.equal(missing.method, null);
      assert.equal(missing.error, 'Codex not configured');

      await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
      const loggedIn = await getStatus();
      assert.equal(loggedIn.authenticated, true);
      assert.equal(loggedIn.configurationStatus, undefined);
      assert.equal(loggedIn.method, 'credentials_file');
    });
  });
});

test('getStatus: an unreadable config.toml leaves auth.json in charge', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'config.toml', 'model_provider = "amazon-bedrock\n');
    await writeCodexFile(homeDir, 'auth.json', JSON.stringify({ OPENAI_API_KEY: 'test-api-key' }));

    await withEnv({}, async () => {
      const status = await getStatus();
      assert.equal(status.authenticated, true);
      assert.equal(status.method, 'api_key');
    });
  });
});

test('getStatus: machine-only Bedrock Runtime configuration reports unverified access, even with an OpenAI login', async () => {
  await withTempHome(async (homeDir) => {
    await writeFile(path.join(homeDir, 'system-config.toml'), 'model_provider = "amazon-bedrock-runtime"\n');
    await withEnv({}, async () => {
      const status = await getStatus();
      assert.equal(status.provider, 'codex');
      assert.equal(status.installed, true);
      assert.equal(status.authenticated, false);
      assert.equal(status.configurationStatus, 'configured');
      assert.equal(status.method, 'bedrock');
      assert.equal(status.email, 'Amazon Bedrock');
      assert.equal(status.error, undefined);

      await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
      assert.deepEqual(await getStatus(), status);
    });
  });
});

test('getStatus: a system config lookup failure preserves the CLI probe and fails both model reads', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
    const failure = new Error('Codex could not resolve the system config directory');
    const auth = new CodexProviderAuth(async () => { throw failure; });
    for (const installed of [true, false]) {
      const version = installed ? '0.173.0' : null;
      auth.checkInstalled = () => ({ installed, exitCode: installed ? 0 : null, version });
      assert.deepEqual(await auth.getStatus(), {
        provider: 'codex', installed, installedVersion: version,
        authenticated: false, configurationStatus: 'unknown', method: null, email: null, error: failure.message,
      });
    }
    await assert.rejects(auth.readBedrockTarget(), failure);
    await assert.rejects(auth.readConfiguredModel(), failure);
  });
});

test('reads user and machine config with a UTF-8 BOM and TOML 1.1 escapes', async () => {
  await withTempHome(async (homeDir) => {
    await writeFile(path.join(homeDir, 'system-config.toml'), '\uFEFFmodel_provider = "amazon-bedro\\x63k-runtime"\n');
    await writeCodexFile(homeDir, 'config.toml', '\uFEFFmodel = "us.openai.gpt-6-\\x61stra"\n');
    const auth = createAuth();
    assert.equal((await auth.readBedrockTarget())?.endpoint, 'runtime');
    assert.equal(await auth.readConfiguredModel(), 'us.openai.gpt-6-astra');
  });
});

const assertSystemConfigFailure = async (auth: CodexProviderAuth, reason: RegExp) => {
  const status = await getStatus(auth);
  assert.equal(status.installed, true);
  assert.equal(status.authenticated, false);
  assert.equal(status.configurationStatus, 'unknown');
  assert.equal(status.method, null);
  assert.equal(status.email, null);
  assert.ok(status.error);
  assert.match(status.error, reason);
  await assert.rejects(auth.readBedrockTarget(), reason);
  await assert.rejects(auth.readConfiguredModel(), reason);
  return status.error;
};

test('a malformed system config reports the failure without exposing TOML or using an OpenAI login', async () => {
  await withTempHome(async (homeDir) => {
    await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
    await writeFile(path.join(homeDir, 'system-config.toml'), 'api_key = "private-fixture-value\n');
    const error = await assertSystemConfigFailure(createAuth(), /Codex system config.*invalid TOML/i);
    assert.doesNotMatch(error, /private-fixture-value/);
  });
});

test('permission denied on the system config prevents fallback to the user credentials and model', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async () => {
  await withTempHome(async (homeDir) => {
    const systemPath = path.join(homeDir, 'system-config.toml');
    await writeFile(systemPath, bedrockConfig('amazon-bedrock-runtime'));
    await writeCodexFile(homeDir, 'config.toml', 'model = "gpt-6-sol"\n');
    await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
    await chmod(systemPath, 0o000);
    try {
      await assertSystemConfigFailure(createAuth(), /Codex system config.*EACCES/);
    } finally {
      await chmod(systemPath, 0o600);
    }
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

test('getStatus: reads auth.json from the same CODEX_HOME as config.toml', async () => {
  await withTempHome(async (homeDir) => {
    // ~/.codex holds a ChatGPT login; the CODEX_HOME the CLI runs with has none.
    await writeCodexFile(homeDir, 'auth.json', chatGptLogin);
    const codexHome = path.join(homeDir, 'codex-home');
    await mkdir(codexHome, { recursive: true });
    await writeFile(path.join(codexHome, 'config.toml'), 'model_provider = "openai"\n');

    await withEnv({}, async () => {
      assert.equal((await getStatus()).authenticated, true);

      process.env.CODEX_HOME = codexHome;
      const unconfigured = await getStatus();
      assert.equal(unconfigured.authenticated, false);
      assert.equal(unconfigured.error, 'Codex not configured');

      await writeFile(path.join(codexHome, 'auth.json'), chatGptLogin);
      assert.equal((await getStatus()).authenticated, true);
    });
  });
});
