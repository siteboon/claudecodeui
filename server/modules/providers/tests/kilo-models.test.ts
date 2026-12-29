import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';

import {
  KiloProviderModels,
  type KiloListModel,
} from '@/modules/providers/list/kilo/kilo-models.provider.js';

// A placeholder, never a real credential: assertions check it never leaks into a listing.
const CREDENTIAL_SECRET = 'kilo-test-credential-value-0000';

const KILO_ENV_KEYS = [
  'KILO_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'KILO_CONFIG_CONTENT',
  'KILO_CONFIG',
  'KILO_CONFIG_DIR',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
];

const fakeModel = (value: string, label = value): KiloListModel => ({
  value,
  label,
  description: 'Test provider',
});

const withIsolatedHome = async (
  runTest: (homeDir: string) => Promise<void>,
  setUp?: (homeDir: string) => Promise<void>,
): Promise<void> => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kilo-models-'));
  const originalHomedir = os.homedir;
  const originalEnv = KILO_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  (os as any).homedir = () => homeDir;
  for (const key of KILO_ENV_KEYS) {
    delete process.env[key];
  }

  try {
    await mkdir(path.join(homeDir, '.config', 'kilo'), { recursive: true });
    if (setUp) {
      await setUp(homeDir);
    }
    await runTest(homeDir);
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


/** Boots a throwaway CloudCLI database, so `sessionsDb` reads land in a real
 * `sessions` table on machines where the app database was never created. */
const withAppDatabase = async (runTest: () => Promise<void>): Promise<void> => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'kilo-models-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  try {
    await initializeDatabase();
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
};

const getModel = (list: KiloListModel[]): KiloProviderModels =>
  new KiloProviderModels(() => Promise.resolve(list));

/**
 * `kilo account login` writes gateway and BYOK credentials into kilo.db's
 * `credential` table; those integrations are connected for model filtering.
 */
const seedCredentialDatabase = async (homeDir: string, integrationIds: string[]): Promise<void> => {
  const dataDir = path.join(homeDir, '.local', 'share', 'kilo');
  await mkdir(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'kilo.db'));
  try {
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, active INTEGER)');
    for (const [index, integrationId] of integrationIds.entries()) {
      db.prepare('INSERT INTO credential (id, integration_id, label, value) VALUES (?, ?, ?, ?)')
        .run(`cred-${index}`, integrationId, 'Imported', CREDENTIAL_SECRET);
    }
  } finally {
    db.close();
  }
};

/** Seeds one kilo.db session row with the given `session.model` JSON value. */
const seedKiloSessionModel = async (homeDir: string, sessionId: string, model: unknown): Promise<void> => {
  const dataDir = path.join(homeDir, '.local', 'share', 'kilo');
  await mkdir(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'kilo.db'));
  try {
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, model TEXT, agent TEXT, directory TEXT, time_updated INTEGER, time_created INTEGER)');
    db.prepare('INSERT INTO session (id, model) VALUES (?, ?)')
      .run(sessionId, model === undefined ? null : JSON.stringify(model));
  } finally {
    db.close();
  }
};

test('a gateway-only install keeps kilo models and filters unconnected providers', async () => {
  await withIsolatedHome(async () => {
    const definition = await getModel([
      fakeModel('kilo/kilo-auto/free', 'Auto Free'),
      fakeModel('kilo/testorg/test-model', 'Test model'),
      fakeModel('openai/gpt-test', 'GPT test'),
      fakeModel('anthropic/claude-test', 'Claude test'),
    ]).getSupportedModels();

    assert.deepEqual(
      definition.OPTIONS.map((option) => option.value),
      ['kilo/kilo-auto/free', 'kilo/testorg/test-model'],
    );
    assert.equal(definition.DEFAULT, 'kilo/kilo-auto/free');
  });
});

test('an empty listing falls back to the curated gateway catalog', async () => {
  await withIsolatedHome(async () => {
    const definition = await getModel([]).getSupportedModels();

    assert.ok(definition.OPTIONS.length > 0);
    for (const option of definition.OPTIONS) {
      assert.ok(option.value.startsWith('kilo/'), `unexpected non-gateway model ${option.value}`);
    }
    assert.equal(definition.DEFAULT, 'kilo/kilo-auto/free');
  });
});

test('a kilo.db credential connects that integration and never leaks its value', async () => {
  await withIsolatedHome(async (homeDir) => {
    await seedCredentialDatabase(homeDir, ['kilo', 'deepseek']);
    const definition = await getModel([
      fakeModel('kilo/kilo-auto/free', 'Auto Free'),
      fakeModel('deepseek/deepseek-v4', 'DeepSeek V4'),
      fakeModel('openai/gpt-test', 'GPT test'),
    ]).getSupportedModels();

    assert.deepEqual(
      definition.OPTIONS.map((option) => option.value).sort(),
      ['deepseek/deepseek-v4', 'kilo/kilo-auto/free'],
    );
    assert.equal(JSON.stringify(definition).includes(CREDENTIAL_SECRET), false);
  });
});

test('auth.json and environment keys connect providers', async () => {
  await withIsolatedHome(async (homeDir) => {
    await mkdir(path.join(homeDir, '.local', 'share', 'kilo'), { recursive: true });
    await (await import('node:fs/promises')).writeFile(
      path.join(homeDir, '.local', 'share', 'kilo', 'auth.json'),
      JSON.stringify({ openai: { type: 'api', key: 'sk-test' } }),
      'utf8',
    );
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    const definition = await getModel([
      fakeModel('kilo/kilo-auto/free', 'Auto Free'),
      fakeModel('openai/gpt-test', 'GPT test'),
      fakeModel('anthropic/claude-test', 'Claude test'),
    ]).getSupportedModels();

    assert.deepEqual(
      definition.OPTIONS.map((option) => option.value).sort(),
      ['anthropic/claude-test', 'kilo/kilo-auto/free', 'openai/gpt-test'],
    );
  });
});

test('a v1 provider config entry connects that provider', async () => {
  await withIsolatedHome(async () => {
    process.env.KILO_CONFIG_CONTENT = JSON.stringify({ provider: { 'z-ai': { apiKey: 'sk-test' } } });
    const definition = await getModel([
      fakeModel('kilo/kilo-auto/free', 'Auto Free'),
      fakeModel('z-ai/glm-9', 'GLM 9'),
    ]).getSupportedModels();

    assert.deepEqual(
      definition.OPTIONS.map((option) => option.value).sort(),
      ['kilo/kilo-auto/free', 'z-ai/glm-9'],
    );
  });
});

test('the active model resolves from the kilo.db session row', async () => {
  await withAppDatabase(async () => {
  await withIsolatedHome(async (homeDir) => {
    await seedKiloSessionModel(homeDir, 'kilo-ses-1', { id: 'kilo-auto/free', providerID: 'kilo' });
    const provider = getModel([fakeModel('kilo/kilo-auto/free', 'Auto Free')]);
    const active = await provider.getCurrentActiveModel('kilo-ses-1');
    assert.equal(active.model, 'kilo/kilo-auto/free');
  });
  });
});

test('a session without a stored model falls back to the connected default', async () => {
  await withAppDatabase(async () => {
  await withIsolatedHome(async (homeDir) => {
    await seedKiloSessionModel(homeDir, 'kilo-ses-2', null);
    const provider = getModel([fakeModel('kilo/kilo-auto/free', 'Auto Free')]);
    const active = await provider.getCurrentActiveModel('kilo-ses-2');
    assert.equal(active.model, 'kilo/kilo-auto/free');
  });
  });
});
