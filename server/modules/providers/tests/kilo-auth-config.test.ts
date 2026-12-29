import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import Database from 'better-sqlite3';

import { KiloProviderAuth } from '@/modules/providers/list/kilo/kilo-auth.provider.js';

// A placeholder, never a real key: the assertions check it never leaks into the status.
const FAKE_KEY = 'fake-kilo-test-key-0000';
const SET_VAR = 'CLOUDCLI_TEST_KILO_SET_KEY';
const UNSET_VAR = 'CLOUDCLI_TEST_KILO_UNSET_KEY';
const BLANK_VAR = 'CLOUDCLI_TEST_KILO_BLANK_KEY';

const AUTH_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'KILO_CONFIG',
  'KILO_CONFIG_CONTENT',
  'KILO_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  SET_VAR,
  UNSET_VAR,
  BLANK_VAR,
];

type Setup = (homeDir: string, configDir: string) => Promise<void>;

/**
 * Reads the status against a throwaway home with every credential variable
 * cleared, so the result depends on the fixture alone. The CLI probe is
 * stubbed: installation is not what these cases are about.
 */
const readStatus = async (setUp: Setup) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kilo-auth-'));
  const configDir = path.join(homeDir, '.config', 'kilo');
  const originalHomedir = os.homedir;
  const originalEnv = AUTH_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  (os as any).homedir = () => homeDir;
  for (const key of AUTH_ENV_KEYS) {
    delete process.env[key];
  }

  try {
    await mkdir(configDir, { recursive: true });
    await setUp(homeDir, configDir);
    const auth = new KiloProviderAuth();
    mock.method(auth, 'checkInstalled', () => ({ installed: true, exitCode: 0, version: 'test' }));
    return await auth.getStatus();
  } finally {
    (os as any).homedir = originalHomedir;
    for (const [key, value] of originalEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(homeDir, { recursive: true, force: true });
  }
};

const writeConfig = (configDir: string, config: unknown, fileName = 'kilo.json') =>
  writeFile(path.join(configDir, fileName), JSON.stringify(config), 'utf8');

const v2Config = (apiKey: unknown) => ({
  providers: { res: { settings: { apiKey }, models: { 'gemini-4-argon': {} } } },
});

const writeKeyFile = async (filePath: string, content = FAKE_KEY): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, 'utf8');
};

const assertAuthenticated = (status: Awaited<ReturnType<typeof readStatus>>, providerId = 'res') => {
  assert.equal(status.authenticated, true);
  assert.equal(status.method, 'config_file');
  assert.equal(status.email, `${providerId} credentials`);
  assert.equal(JSON.stringify(status).includes(FAKE_KEY), false);
};

const assertNotAuthenticated = (status: Awaited<ReturnType<typeof readStatus>>) => {
  assert.equal(status.authenticated, false);
  assert.equal(status.method, null);
  assert.equal(status.error, 'Kilo not configured');
  assert.equal(JSON.stringify(status).includes(FAKE_KEY), false);
};

test('Kilo authenticates the reporter\'s v2 config with a non-empty key file', async () => {
  assertAuthenticated(await readStatus(async (homeDir, configDir) => {
    await writeKeyFile(path.join(homeDir, '.config', 'kilo', 'res.key'));
    await writeConfig(configDir, v2Config('{file:~/.config/kilo/res.key}'));
  }));
});

test('Kilo authenticates literal, {env:} and v1 options.apiKey credentials', async () => {
  assertAuthenticated(await readStatus((_, configDir) => writeConfig(configDir, v2Config(FAKE_KEY))));

  assertAuthenticated(await readStatus(async (_, configDir) => {
    process.env[SET_VAR] = FAKE_KEY;
    await writeConfig(configDir, v2Config(`  {env:${SET_VAR}}  `));
  }));

  assertAuthenticated(await readStatus((_, configDir) => writeConfig(
    configDir,
    { provider: { 'my-proxy': { options: { apiKey: FAKE_KEY } } } },
  )), 'my-proxy');
});

test('Kilo authenticates a commented .jsonc config with trailing commas', async () => {
  assertAuthenticated(await readStatus((_, configDir) => writeFile(
    path.join(configDir, 'kilo.jsonc'),
    `{
      // v2 shape
      "providers": {
        "res": { "settings": { "apiKey": "${FAKE_KEY}", }, }, /* trailing */
      },
    }`,
    'utf8',
  )));
});

test('Kilo still reads the legacy OpenCode config file names', async () => {
  // Kilo (an OpenCode fork) loads opencode.json[c] alongside its own names,
  // so a key configured there still authenticates the reporter.
  assertAuthenticated(await readStatus((_, configDir) =>
    writeConfig(configDir, v2Config(FAKE_KEY), 'opencode.json')));

  assertAuthenticated(await readStatus((_, configDir) =>
    writeConfig(configDir, v2Config(FAKE_KEY), 'opencode.jsonc')));
});

test('Kilo resolves {file:} paths from inline and KILO_CONFIG config', async () => {
  assertAuthenticated(await readStatus(async (homeDir) => {
    await writeKeyFile(path.join(homeDir, 'keys', 'res.key'));
    process.env.KILO_CONFIG_CONTENT = JSON.stringify(v2Config('{file:~/keys/res.key}'));
  }));

  assertAuthenticated(await readStatus(async (homeDir) => {
    const keyPath = path.join(homeDir, 'keys', 'res.key');
    await writeKeyFile(keyPath);
    process.env.KILO_CONFIG_CONTENT = JSON.stringify(v2Config(`{file:${keyPath}}`));
  }));

  // A relative path resolves against the directory of the file that holds it.
  assertAuthenticated(await readStatus(async (homeDir) => {
    const customDir = path.join(homeDir, 'custom');
    await writeKeyFile(path.join(customDir, 'secrets', 'res.key'));
    await writeConfig(customDir, v2Config('{file:secrets/res.key}'), 'custom.json');
    process.env.KILO_CONFIG = path.join(customDir, 'custom.json');
  }));
});

test('Kilo reads the global config from XDG_CONFIG_HOME and KILO_CONFIG_DIR', async () => {
  assertAuthenticated(await readStatus(async (homeDir) => {
    const xdgDir = path.join(homeDir, 'xdg');
    await mkdir(path.join(xdgDir, 'kilo'), { recursive: true });
    await writeConfig(path.join(xdgDir, 'kilo'), v2Config(FAKE_KEY));
    process.env.XDG_CONFIG_HOME = xdgDir;
  }));

  // v2 reads KILO_CONFIG_DIR instead of the global directory and v1 on top of it, so both count.
  assertAuthenticated(await readStatus(async (homeDir, configDir) => {
    const extraDir = path.join(homeDir, 'oc-config');
    await mkdir(extraDir, { recursive: true });
    await writeConfig(extraDir, v2Config(FAKE_KEY));
    await writeConfig(configDir, v2Config(`{env:${UNSET_VAR}}`));
    process.env.KILO_CONFIG_DIR = extraDir;
  }));

  assertAuthenticated(await readStatus(async (homeDir, configDir) => {
    await writeConfig(configDir, v2Config(FAKE_KEY));
    process.env.KILO_CONFIG_DIR = path.join(homeDir, 'empty-oc-config');
  }));

  const status = await readStatus(async (homeDir, configDir) => {
    await writeConfig(configDir, v2Config(FAKE_KEY));
    process.env.XDG_CONFIG_HOME = path.join(homeDir, 'empty-xdg');
  });
  assert.equal(status.authenticated, false);
});

test('Kilo reads auth.json from XDG_DATA_HOME', async () => {
  const status = await readStatus(async (homeDir) => {
    const dataDir = path.join(homeDir, 'xdg-data');
    await mkdir(path.join(dataDir, 'kilo'), { recursive: true });
    await writeFile(path.join(dataDir, 'kilo', 'auth.json'), JSON.stringify({ res: { type: 'api', key: FAKE_KEY } }), 'utf8');
    process.env.XDG_DATA_HOME = dataDir;
  });
  assert.equal(status.authenticated, true);
  assert.equal(status.method, 'credentials_file');
});

test('Kilo does not count {file:} targets that are empty, directories or missing', async () => {
  assertNotAuthenticated(await readStatus(async (homeDir, configDir) => {
    await writeKeyFile(path.join(homeDir, 'empty.key'), '');
    await writeConfig(configDir, v2Config('{file:~/empty.key}'));
  }));

  assertNotAuthenticated(await readStatus(async (homeDir, configDir) => {
    await mkdir(path.join(homeDir, 'key-dir'));
    await writeConfig(configDir, v2Config('{file:~/key-dir}'));
  }));

  assertNotAuthenticated(await readStatus((_, configDir) =>
    writeConfig(configDir, v2Config('{file:~/missing.key}'))));

  // Inline config has no directory to resolve a relative path against, so a
  // key file that would match against the home directory still does not count.
  assertNotAuthenticated(await readStatus(async (homeDir) => {
    await writeKeyFile(path.join(homeDir, 'res.key'));
    process.env.KILO_CONFIG_CONTENT = JSON.stringify(v2Config('{file:res.key}'));
  }));
});

test('Kilo does not count unset, blank or mixed tokens, or keyless providers', async () => {
  for (const apiKey of [`{env:${UNSET_VAR}}`, `{env:${BLANK_VAR}}`, `sk-{env:${UNSET_VAR}}`, '   ', 42]) {
    assertNotAuthenticated(await readStatus(async (_, configDir) => {
      process.env[BLANK_VAR] = '   ';
      await writeConfig(configDir, v2Config(apiKey));
    }));
  }

  assertNotAuthenticated(await readStatus((_, configDir) =>
    writeConfig(configDir, { providers: { res: { models: { 'gemini-4-argon': {} } } } })));
});

test('Kilo still reports a malformed auth.json before looking at config', async () => {
  const status = await readStatus(async (homeDir, configDir) => {
    const authDir = path.join(homeDir, '.local', 'share', 'kilo');
    await mkdir(authDir, { recursive: true });
    await writeFile(path.join(authDir, 'auth.json'), '{ not json', 'utf8');
    await writeConfig(configDir, v2Config(FAKE_KEY));
  });

  assert.equal(status.authenticated, false);
  assert.notEqual(status.error, 'Kilo not configured');
  assert.equal(JSON.stringify(status).includes(FAKE_KEY), false);
});

/**
 * `kilo account login` stores the gateway grant in kilo.db's `credential`
 * table (integration_id `kilo`), not in auth.json — the status must report
 * the account as signed in from that table alone, and ignore credentials
 * that belong to other integrations.
 */
test('Kilo reports the managed-account grant from kilo.db', async () => {
  const writeGrantDatabase = async (homeDir: string, integrationId: string) => {
    const dataDir = path.join(homeDir, '.local', 'share', 'kilo');
    await mkdir(dataDir, { recursive: true });
    const db = new Database(path.join(dataDir, 'kilo.db'));
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, active INTEGER)');
    db.prepare('INSERT INTO credential (id, integration_id, label, value) VALUES (?, ?, ?, ?)')
      .run('cred-1', integrationId, 'Imported', 'credential value stays in the database');
    db.close();
  };

  const gateway = await readStatus(async (homeDir) => {
    await writeGrantDatabase(homeDir, 'kilo');
  });
  assert.equal(gateway.authenticated, true);
  assert.equal(gateway.method, 'managed_account');
  // The credential value itself must never surface in the status.
  assert.equal(JSON.stringify(gateway).includes('credential value'), false);

  assertNotAuthenticated(await readStatus(async (homeDir) => {
    await writeGrantDatabase(homeDir, 'some-other-integration');
  }));
});
