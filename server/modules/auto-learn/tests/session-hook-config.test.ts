import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sessionHookConfig } from '../session-hook-config.service.js';

// What `symlink` fails with where the platform or the user's rights allow no link.
const SYMLINK_UNSUPPORTED_CODES = new Set(['EACCES', 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EPERM']);

const MARKER = '/data/auto-learn/session-hook.mjs';
const COMMAND = `"/usr/bin/node" "${MARKER}" hook claude`;

async function hooksFile(content?: string) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'auto-learn-hooks-'));
  const filePath = path.join(directory, 'settings.json');
  if (content !== undefined) {
    await writeFile(filePath, content, { mode: 0o600 });
  }
  return {
    filePath,
    target: { filePath, event: 'SessionEnd', command: COMMAND, marker: MARKER },
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

// A settings file as Claude Code writes it: two-space indent, a newline at the end.
const SETTINGS_WITH_HOOKS = `${JSON.stringify({
  model: 'opus',
  hooks: {
    PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'prettier --write' }] }],
    SessionEnd: [{ hooks: [{ type: 'command', command: 'say done' }] }],
  },
  env: { A: '1' },
}, null, 2)}\n`;

test('install then remove leaves a file with other hooks byte-identical', async () => {
  const { filePath, target, cleanup } = await hooksFile(SETTINGS_WITH_HOOKS);
  try {
    assert.equal(await sessionHookConfig.isInstalled(target), false);

    await sessionHookConfig.install(target);
    assert.equal(await sessionHookConfig.isInstalled(target), true);
    // The hook went in as the second group of its event, and is that group's only hook.
    assert.deepEqual(await sessionHookConfig.locate(target), { command: COMMAND, groupIndex: 1, handlerIndex: 0 });
    const installed = JSON.parse(await readFile(filePath, 'utf8'));
    assert.deepEqual(installed.hooks.SessionEnd, [
      { hooks: [{ type: 'command', command: 'say done' }] },
      { hooks: [{ type: 'command', command: COMMAND }] },
    ]);
    assert.deepEqual(installed.hooks.PostToolUse, JSON.parse(SETTINGS_WITH_HOOKS).hooks.PostToolUse);
    // Windows has no such permission bits.
    if (process.platform !== 'win32') {
      assert.equal((await lstat(filePath)).mode & 0o777, 0o600);
    }

    await sessionHookConfig.remove(target);
    assert.equal(await readFile(filePath, 'utf8'), SETTINGS_WITH_HOOKS);
  } finally {
    await cleanup();
  }
});

test('install then remove leaves a file without hooks byte-identical', async () => {
  const original = '{\n\t"model": "opus"\n}';
  const { filePath, target, cleanup } = await hooksFile(original);
  try {
    await sessionHookConfig.install(target);
    assert.match(await readFile(filePath, 'utf8'), /^\{\n\t"model": "opus",\n\t"hooks": \{/);

    await sessionHookConfig.remove(target);
    assert.equal(await readFile(filePath, 'utf8'), original);
  } finally {
    await cleanup();
  }
});

test('install twice keeps one entry and follows a changed command', async () => {
  const { filePath, target, cleanup } = await hooksFile('{}\n');
  try {
    await sessionHookConfig.install(target);
    await sessionHookConfig.install(target);
    await sessionHookConfig.install({ ...target, command: `"/opt/node" "${MARKER}" hook claude` });

    const { hooks } = JSON.parse(await readFile(filePath, 'utf8'));
    assert.deepEqual(hooks.SessionEnd, [
      { hooks: [{ type: 'command', command: `"/opt/node" "${MARKER}" hook claude` }] },
    ]);
  } finally {
    await cleanup();
  }
});

test('a hook with arguments is written in exec form, found by its arguments, and follows a change of form', async () => {
  const { filePath, target, cleanup } = await hooksFile('{}\n');
  const launcher = '/data/auto-learn/session-hook-launcher.cmd';
  const execTarget = { ...target, command: 'cmd.exe', args: ['/d', '/c', launcher, 'hook', 'claude'], marker: '/data/auto-learn/session-hook' };
  const readHooks = async () => JSON.parse(await readFile(filePath, 'utf8')).hooks.SessionEnd;
  try {
    await sessionHookConfig.install(execTarget);
    assert.deepEqual(await readHooks(), [{ hooks: [{ type: 'command', command: 'cmd.exe', args: execTarget.args }] }]);
    // The program names nothing of ours. The launcher among the arguments does.
    assert.deepEqual(await sessionHookConfig.locate(execTarget), {
      command: `cmd.exe /d /c ${launcher} hook claude`,
      groupIndex: 0,
      handlerIndex: 0,
    });

    // The same hook in shell form: one entry, and the arguments are gone.
    const shellTarget = { ...target, marker: execTarget.marker };
    await sessionHookConfig.install(shellTarget);
    assert.deepEqual(await readHooks(), [{ hooks: [{ type: 'command', command: COMMAND }] }]);

    // And back, with other arguments.
    await sessionHookConfig.install({ ...execTarget, args: ['/c', launcher, 'hook', 'claude'] });
    assert.deepEqual(await readHooks(), [{ hooks: [{ type: 'command', command: 'cmd.exe', args: ['/c', launcher, 'hook', 'claude'] }] }]);

    await sessionHookConfig.remove(execTarget);
    assert.equal(await readFile(filePath, 'utf8'), '{}\n');
  } finally {
    await cleanup();
  }
});

test('remove takes its hook out of a group it shares and keeps the group', async () => {
  const shared = { hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'say done' }, { type: 'command', command: COMMAND }] }] } };
  const { filePath, target, cleanup } = await hooksFile(JSON.stringify(shared, null, 2));
  try {
    await sessionHookConfig.remove(target);
    assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), {
      hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
    });
  } finally {
    await cleanup();
  }
});

test('a missing file reads as not installed and is created by install', async () => {
  const { filePath, target, cleanup } = await hooksFile();
  try {
    assert.equal(await sessionHookConfig.isInstalled(target), false);
    await sessionHookConfig.remove(target);
    await assert.rejects(readFile(filePath, 'utf8'), { code: 'ENOENT' });

    await sessionHookConfig.install(target);
    assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), {
      hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: COMMAND }] }] },
    });
  } finally {
    await cleanup();
  }
});

test('a file with a byte order mark, in UTF-8 or UTF-16LE, is read and written back in its encoding', async () => {
  for (const [byteOrderMark, encoding] of [[[0xef, 0xbb, 0xbf], 'utf8'], [[0xff, 0xfe], 'utf16le']] as const) {
    const original = Buffer.concat([Buffer.from(byteOrderMark), Buffer.from(SETTINGS_WITH_HOOKS, encoding)]);
    const { filePath, target, cleanup } = await hooksFile();
    try {
      await writeFile(filePath, original);
      await sessionHookConfig.install(target);

      const installed = await readFile(filePath);
      assert.deepEqual([...installed.subarray(0, byteOrderMark.length)], [...byteOrderMark]);
      assert.equal(JSON.parse(installed.subarray(byteOrderMark.length).toString(encoding)).hooks.SessionEnd.length, 2);
      assert.equal(await sessionHookConfig.isInstalled(target), true);
      // The temporary file of the write is gone.
      assert.deepEqual(await readdir(path.dirname(filePath)), ['settings.json']);

      await sessionHookConfig.remove(target);
      assert.equal((await readFile(filePath)).equals(original), true);
    } finally {
      await cleanup();
    }
  }
});

test('a file that holds nothing reads as an empty document, the way the CLIs load it', async () => {
  for (const content of ['', ' \n']) {
    const { filePath, target, cleanup } = await hooksFile(content);
    try {
      assert.equal(await sessionHookConfig.isInstalled(target), false);
      await sessionHookConfig.install(target);
      assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')), {
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: COMMAND }] }] },
      });
    } finally {
      await cleanup();
    }
  }
});

test('a file that is not a JSON object is refused and left untouched', async () => {
  for (const content of ['{ "model": "opus", }', '[]', '{ "hooks": [] }', '{ "hooks": { "SessionEnd": {} } }']) {
    const { filePath, target, cleanup } = await hooksFile(content);
    try {
      await assert.rejects(sessionHookConfig.install(target), { code: 'AUTO_LEARN_HOOK_FILE_INVALID', statusCode: 409 });
      await assert.rejects(sessionHookConfig.remove(target), { code: 'AUTO_LEARN_HOOK_FILE_INVALID' });
      assert.equal(await readFile(filePath, 'utf8'), content);
    } finally {
      await cleanup();
    }
  }
});

test('a link to a hooks file that does not exist stays a link, and the file is created where it points', async (t) => {
  const { filePath, target, cleanup } = await hooksFile();
  const realPath = path.join(path.dirname(filePath), 'real-settings.json');
  try {
    try {
      // A relative link, the way a synced config folder holds one.
      await symlink('real-settings.json', filePath, 'file');
    } catch (error) {
      // Windows links a file only in Developer Mode or for an administrator.
      if (!SYMLINK_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
      t.skip('File links cannot be created in this environment');
      return;
    }
    assert.equal(await sessionHookConfig.isInstalled(target), false);

    await sessionHookConfig.install(target);
    assert.equal((await lstat(filePath)).isSymbolicLink(), true);
    assert.equal(JSON.parse(await readFile(realPath, 'utf8')).hooks.SessionEnd.length, 1);
    assert.equal(await sessionHookConfig.isInstalled(target), true);
  } finally {
    await cleanup();
  }
});

test('a symlinked hooks file stays a link and its target takes the change', async (t) => {
  const { filePath, target, cleanup } = await hooksFile();
  const realPath = path.join(path.dirname(filePath), 'real-settings.json');
  try {
    await writeFile(realPath, '{}\n');
    try {
      await symlink(realPath, filePath, 'file');
    } catch (error) {
      // Windows links a file only in Developer Mode or for an administrator.
      if (!SYMLINK_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
        throw error;
      }
      t.skip('File links cannot be created in this environment');
      return;
    }

    await sessionHookConfig.install(target);
    assert.equal((await lstat(filePath)).isSymbolicLink(), true);
    assert.equal(JSON.parse(await readFile(realPath, 'utf8')).hooks.SessionEnd.length, 1);
  } finally {
    await cleanup();
  }
});
