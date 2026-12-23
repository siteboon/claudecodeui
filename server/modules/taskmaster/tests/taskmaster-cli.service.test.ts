import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

  const resolved = cli.resolve(['/work/repo']);

  assert.equal(resolved?.executable, '/usr/local/bin/task-master');
  assert.equal(resolved?.environment.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(resolved?.environment.OTHER, 'kept');
});

test('a project with only its own CLI has none', () => {
  const cli = createCli({
    pathValue: '/work/repo/node_modules/.bin:/usr/bin',
    executables: ['/work/repo/node_modules/.bin/task-master'],
  });

  assert.equal(cli.resolve(['/work/repo']), null);
  // Only the projects given are left out.
  assert.equal(cli.resolve(['/work/other'])?.executable, '/work/repo/node_modules/.bin/task-master');
});

test('every project given is left out, as for the installation check', () => {
  const cli = createCli({
    pathValue: '/work/a/node_modules/.bin:/work/b/tools:/usr/local/bin',
    executables: ['/work/a/node_modules/.bin/task-master', '/work/b/tools/task-master', '/usr/local/bin/task-master'],
  });

  assert.equal(cli.resolve(['/work/a', '/work/b'])?.executable, '/usr/local/bin/task-master');
  assert.equal(cli.resolve(['/work/a', '/work/b'])?.environment.PATH, '/usr/local/bin');
});

test('a folder whose name starts with two dots is still inside the project', () => {
  const cli = createCli({
    pathValue: '/work/repo/..cache/bin:/usr/local/bin',
    executables: ['/work/repo/..cache/bin/task-master', '/usr/local/bin/task-master'],
  });

  assert.equal(cli.resolve(['/work/repo'])?.executable, '/usr/local/bin/task-master');
});

test('the task-master-ai program, the MCP server, is not taken for the CLI', () => {
  const cli = createCli({
    pathValue: '/usr/local/bin',
    executables: ['/usr/local/bin/task-master-ai'],
  });

  assert.equal(cli.resolve(['/work/repo']), null);
});

test('a project that contains the home directory keeps the CLI installed in it', () => {
  const cli = createCli({
    pathValue: '/home/user/.npm-global/bin:/usr/bin',
    home: '/home/user',
    executables: ['/home/user/.npm-global/bin/task-master'],
  });

  assert.equal(cli.resolve(['/home/user'])?.executable, '/home/user/.npm-global/bin/task-master');
  assert.equal(cli.resolve(['/home'])?.executable, '/home/user/.npm-global/bin/task-master');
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

  const resolved = cli.resolve(['C:\\work\\repo']);

  assert.equal(resolved?.executable, 'C:\\Users\\user\\AppData\\Roaming\\npm\\task-master.cmd');
  assert.equal(resolved?.environment.PATH, 'C:\\Users\\user\\AppData\\Roaming\\npm');
  assert.equal(resolved?.environment.NoDefaultCurrentDirectoryInExePath, '1');
});

test('the init command names the CLI by its quoted path, and stays short when PATH is unchanged', () => {
  const posix = createCli({ pathValue: '/usr/local/bin', executables: [] });
  const windows = createCli({ platform: 'win32', pathValue: 'C:\\npm', executables: [] });

  assert.equal(
    posix.buildInitCommand({ executable: "/opt/it's here/task-master", environment: { PATH: '/usr/local/bin' } }),
    `'/opt/it'\\''s here/task-master' init`,
  );
  // PowerShell takes the curly single quotes for quotes too, and a Windows
  // user folder can have one in its name.
  assert.equal(
    windows.buildInitCommand({
      executable: 'C:\\Users\\o\'brien\u2019s\\npm\\task-master.cmd',
      environment: { PATH: 'C:\\npm' },
    }),
    "$env:NoDefaultCurrentDirectoryInExePath = '1'; & 'C:\\Users\\o''brien\u2019\u2019s\\npm\\task-master.cmd' init",
  );
});

test('the init command carries the PATH the lookup cleaned, for the terminal in the project', () => {
  const posix = createCli({
    pathValue: '/work/repo/node_modules/.bin:/usr/local/bin:/usr/bin',
    executables: ['/usr/local/bin/task-master'],
  });
  const posixCli = posix.resolve(['/work/repo']);
  assert.ok(posixCli);
  assert.equal(
    posix.buildInitCommand(posixCli),
    `PATH='/usr/local/bin:/usr/bin' '/usr/local/bin/task-master' init`,
  );

  const windows = createCli({
    platform: 'win32',
    pathValue: "C:\\work\\o'repo\\node_modules\\.bin;C:\\npm",
    home: 'C:\\Users\\user',
    executables: ['C:\\npm\\task-master.cmd'],
  });
  const windowsCli = windows.resolve(["C:\\work\\o'repo"]);
  assert.ok(windowsCli);
  assert.equal(
    windows.buildInitCommand(windowsCli),
    "$env:Path = 'C:\\npm'; $env:NoDefaultCurrentDirectoryInExePath = '1'; & 'C:\\npm\\task-master.cmd' init",
  );
});

test('the setup terminal starts the node it would start outside the project', {
  skip: process.platform === 'win32',
}, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taskmaster-init-'));
  try {
    const projectPath = path.join(root, 'repo');
    const projectBin = path.join(projectPath, 'node_modules', '.bin');
    const installedBin = path.join(root, 'installed', 'bin');
    const record = path.join(root, 'ran.txt');
    const writeProgram = (filePath: string, body: string) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    // The installed CLI starts `node` through PATH, as its `#!/usr/bin/env node` line does.
    writeProgram(path.join(installedBin, 'task-master'), 'node "$@"');
    writeProgram(path.join(installedBin, 'node'), `echo "installed node $*" >> "${record}"`);
    writeProgram(path.join(projectBin, 'node'), `echo "repository node $*" >> "${record}"`);
    const serverPath = [projectBin, installedBin, '/usr/bin', '/bin'].join(':');

    const cli = createTaskmasterCliService({
      environment: { PATH: serverPath },
      platform: process.platform,
      getHomeDirectory: () => path.join(root, 'home'),
      isExecutableFile: (filePath) => {
        try {
          fs.accessSync(filePath, fs.constants.X_OK);
          return fs.statSync(filePath).isFile();
        } catch {
          return false;
        }
      },
    });
    const resolved = cli.resolve([projectPath]);
    assert.equal(resolved?.executable, path.join(installedBin, 'task-master'));

    // As the shell socket starts it: `bash -c`, in the project, with the server's PATH.
    const result = spawnSync('bash', ['-c', cli.buildInitCommand(resolved)], {
      cwd: projectPath,
      env: { PATH: serverPath },
    });

    assert.equal(result.status, 0);
    assert.equal(fs.readFileSync(record, 'utf8'), 'installed node init\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
