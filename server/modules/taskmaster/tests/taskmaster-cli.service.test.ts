import assert from 'node:assert/strict';
import test from 'node:test';

import { createTaskmasterCliService } from '../taskmaster-cli.service.js';

function createCli(options: {
  platform?: NodeJS.Platform;
  pathValue: string;
  home?: string;
  executables: string[];
  pathext?: string;
}) {
  const environment: NodeJS.ProcessEnv = { PATH: options.pathValue, OTHER: 'kept' };
  if (options.pathext) environment.PATHEXT = options.pathext;
  return createTaskmasterCliService({
    environment,
    platform: options.platform ?? 'linux',
    getHomeDirectory: () => options.home ?? '/home/user',
    isExecutableFile: (filePath) => options.executables.includes(filePath),
  });
}

test('the CLI is found outside the project, and the project is left out of PATH', () => {
  const cli = createCli({
    pathValue: [
      '/work/repo/node_modules/.bin',
      'node_modules/.bin',
      '.',
      '',
      '/usr/local/bin',
      '/usr/bin',
    ].join(':'),
    executables: ['/work/repo/node_modules/.bin/task-master', 'node_modules/.bin/task-master', '/usr/local/bin/task-master'],
  });

  const resolved = cli.resolve('/work/repo');

  assert.equal(resolved?.executable, '/usr/local/bin/task-master');
  assert.equal(resolved?.environment.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(resolved?.environment.OTHER, 'kept');
});

test('a project with only its own CLI has none', () => {
  const cli = createCli({
    pathValue: '/work/repo/node_modules/.bin:/usr/bin',
    executables: ['/work/repo/node_modules/.bin/task-master'],
  });

  assert.equal(cli.resolve('/work/repo'), null);
  // Without a project, as for the installation check, only relative entries go.
  assert.equal(cli.resolve()?.executable, '/work/repo/node_modules/.bin/task-master');
});

test('the task-master-ai program, the MCP server, is not taken for the CLI', () => {
  const cli = createCli({
    pathValue: '/usr/local/bin',
    executables: ['/usr/local/bin/task-master-ai'],
  });

  assert.equal(cli.resolve('/work/repo'), null);
});

test('a project that contains the home directory keeps the CLI installed in it', () => {
  const cli = createCli({
    pathValue: '/home/user/.npm-global/bin:/usr/bin',
    home: '/home/user',
    executables: ['/home/user/.npm-global/bin/task-master'],
  });

  assert.equal(cli.resolve('/home/user')?.executable, '/home/user/.npm-global/bin/task-master');
  assert.equal(cli.resolve('/home')?.executable, '/home/user/.npm-global/bin/task-master');
});

test('on Windows the .cmd shim is found and cmd.exe does not search the project', () => {
  const cli = createCli({
    platform: 'win32',
    pathValue: 'C:\\work\\repo\\node_modules\\.bin;.;C:\\Users\\user\\AppData\\Roaming\\npm',
    home: 'C:\\Users\\user',
    pathext: '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.PS1',
    executables: [
      'C:\\work\\repo\\node_modules\\.bin\\task-master.cmd',
      'C:\\Users\\user\\AppData\\Roaming\\npm\\task-master.ps1',
      'C:\\Users\\user\\AppData\\Roaming\\npm\\task-master.cmd',
    ],
  });

  const resolved = cli.resolve('C:\\work\\repo');

  assert.equal(resolved?.executable, 'C:\\Users\\user\\AppData\\Roaming\\npm\\task-master.cmd');
  assert.equal(resolved?.environment.PATH, 'C:\\Users\\user\\AppData\\Roaming\\npm');
  assert.equal(resolved?.environment.NoDefaultCurrentDirectoryInExePath, '1');
});

test('the init command names the CLI by its quoted path for the plain shell', () => {
  const posix = createCli({ pathValue: '', executables: [] });
  const windows = createCli({ platform: 'win32', pathValue: '', executables: [] });

  assert.equal(posix.buildInitCommand("/opt/it's here/task-master"), `'/opt/it'\\''s here/task-master' init`);
  assert.equal(
    windows.buildInitCommand("C:\\Users\\o'brien\\npm\\task-master.cmd"),
    `& 'C:\\Users\\o''brien\\npm\\task-master.cmd' init`,
  );
});
