import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The registry resolves its plugins directory from the home directory when it loads, so point
// HOME (and USERPROFILE, which os.homedir() reads on Windows) at a throwaway directory first.
// The test runner gives each test file its own process.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-slots-'));
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
process.env.HOME = home;
process.env.USERPROFILE = home;
const restoreEnv = (key: 'HOME' | 'USERPROFILE', value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};
test.after(() => {
  restoreEnv('HOME', previousHome);
  restoreEnv('USERPROFILE', previousUserProfile);
  fs.rmSync(home, { recursive: true, force: true });
});

const { scanPlugins, validateManifest } = await import('@/modules/plugins/plugin-registry.service.js');

const base = { name: 'demo', displayName: 'Demo', entry: 'dist/index.js' };

test('slot accepts tab and panel', () => {
  assert.deepEqual(validateManifest({ ...base, slot: 'tab' }), { valid: true });
  assert.deepEqual(validateManifest({ ...base, slot: 'panel' }), { valid: true });
  assert.equal(validateManifest({ ...base, slot: 'sidebar' }).valid, false);
});

test('slots accepts a non-empty array of known slots', () => {
  assert.deepEqual(validateManifest({ ...base, slots: ['tab', 'panel'] }), { valid: true });
  assert.deepEqual(validateManifest({ ...base, slots: ['panel'] }), { valid: true });
  for (const slots of ['panel', [], ['panel', 'home'], [42]]) {
    assert.equal(validateManifest({ ...base, slots }).valid, false, JSON.stringify(slots));
  }
});

test('scanPlugins reports the slots each manifest asks for', () => {
  const writeManifest = (dirName: string, manifest: Record<string, unknown>) => {
    const dir = path.join(home, '.claude-code-ui', 'plugins', dirName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...base, name: dirName, ...manifest }));
  };
  writeManifest('legacy', {});
  writeManifest('panel-only', { slot: 'panel' });
  writeManifest('both', { slots: ['panel', 'tab', 'panel'] });

  const bySlots = Object.fromEntries(scanPlugins().map((p: { name: string; slot: string; slots: string[] }) => [
    p.name, { slot: p.slot, slots: p.slots },
  ]));

  assert.deepEqual(bySlots, {
    legacy: { slot: 'tab', slots: ['tab'] },
    'panel-only': { slot: 'panel', slots: ['panel'] },
    both: { slot: 'panel', slots: ['panel', 'tab'] },
  });
});
