import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import spawn from 'cross-spawn';
import express from 'express';

import { connectedClients } from '@/modules/websocket/index.js';

import { createTaskmasterCliService } from '../taskmaster-cli.service.js';
import { createTaskmasterRouter } from '../taskmaster.routes.js';

/** A CLI lookup that always finds an installed program; the spawn stub decides the rest. */
const installedCli: Parameters<typeof createTaskmasterRouter>[0]['taskmasterCli'] = {
  resolve: () => ({ executable: '/usr/local/bin/task-master', environment: { PATH: '/usr/local/bin' } }),
  buildInitCommand: (cli) => `'${cli.executable}' init`,
};

test('tasks route resolves project ids through the injected project adapter', async () => {
  const resolvedIds: string[] = [];
  const router = createTaskmasterRouter({
    fileSystem: {} as typeof import('node:fs'),
    fileSystemPromises: {} as typeof import('node:fs/promises'),
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: installedCli,
    listProjectPaths: () => [],
    resolveProjectPathById: (projectId) => { resolvedIds.push(projectId); return null; },
    taskmasterService: {
      detectMcpServer: async () => ({
        hasMCPServer: false,
        reason: 'Not configured',
        hasConfig: false,
      }),
    },
  });
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/tasks/project-1`);
    assert.equal(response.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.deepEqual(resolvedIds, ['project-1']);
});

test('MCP status route delegates detection to the injected TaskMaster service', async () => {
  let detectionCount = 0;
  const router = createTaskmasterRouter({
    fileSystem: {} as typeof import('node:fs'),
    fileSystemPromises: {} as typeof import('node:fs/promises'),
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: installedCli,
    listProjectPaths: () => [],
    resolveProjectPathById: () => null,
    taskmasterService: {
      detectMcpServer: async () => {
        detectionCount += 1;
        return {
          hasMCPServer: true,
          isConfigured: true,
          hasApiKeys: false,
          scope: 'user',
          config: {
            command: 'npx',
            args: ['-y', 'task-master-ai'],
            url: null,
            envVars: [],
            type: 'stdio',
          },
        };
      },
    },
  });
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/mcp-status`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      hasMCPServer: true,
      isConfigured: true,
      hasApiKeys: false,
      scope: 'user',
      config: {
        command: 'npx',
        args: ['-y', 'task-master-ai'],
        url: null,
        envVars: [],
        type: 'stdio',
      },
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.equal(detectionCount, 1);
});

test('TaskMaster process errors use the endpoint failure response and settle once', async () => {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  const router = createTaskmasterRouter({
    fileSystem: { constants: { F_OK: 0 } } as typeof import('node:fs'),
    fileSystemPromises: {
      access: async () => { throw new Error('not initialized'); },
    } as unknown as typeof import('node:fs/promises'),
    spawnProcess: (() => {
      process.nextTick(() => {
        child.emit('error', new Error('spawn failed'));
        child.emit('close', 1);
      });
      return child;
    }) as unknown as Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: installedCli,
    listProjectPaths: () => [],
    resolveProjectPathById: () => '/workspace/project',
    taskmasterService: {
      detectMcpServer: async () => ({
        hasMCPServer: false,
        reason: 'Not configured',
        hasConfig: false,
      }),
    },
  });
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/init/project-1`, {
      method: 'POST',
    });
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: 'Failed to initialize TaskMaster',
      message: 'spawn failed',
      code: null,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('TaskMaster broadcasts reach only the tracked chat clients', async () => {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  const chatClient = { readyState: 1, frames: [] as string[], send(data: string) { this.frames.push(data); } };
  const closingClient = { readyState: 3, frames: [] as string[], send(data: string) { this.frames.push(data); } };

  const router = createTaskmasterRouter({
    fileSystem: { constants: { F_OK: 0 } } as typeof import('node:fs'),
    fileSystemPromises: {
      access: async () => { throw new Error('not initialized'); },
    } as unknown as typeof import('node:fs/promises'),
    spawnProcess: (() => {
      process.nextTick(() => child.emit('close', 0));
      return child;
    }) as unknown as Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: installedCli,
    listProjectPaths: () => [],
    resolveProjectPathById: () => '/workspace/project',
    taskmasterService: {
      detectMcpServer: async () => ({
        hasMCPServer: false,
        reason: 'Not configured',
        hasConfig: false,
      }),
    },
  });
  const app = express().use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  connectedClients.add(chatClient as never);
  connectedClients.add(closingClient as never);
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/taskmaster/init/project-1`, {
      method: 'POST',
    });
    assert.equal(response.status, 200);

    assert.equal(chatClient.frames.length, 1);
    const frame = JSON.parse(chatClient.frames[0]) as Record<string, unknown>;
    assert.equal(frame.type, 'taskmaster-project-updated');
    assert.equal(frame.projectId, 'project-1');
    assert.equal(closingClient.frames.length, 0);
  } finally {
    connectedClients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const noMcpServer = {
  detectMcpServer: async () => ({ hasMCPServer: false, reason: 'Not configured', hasConfig: false }),
};

async function withRouter(
  router: ReturnType<typeof createTaskmasterRouter>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express().use(express.json()).use('/api/taskmaster', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/taskmaster`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('changing a task runs the installed CLI, never a program the repository ships', {
  skip: process.platform === 'win32',
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taskmaster-cli-'));
  try {
    const projectPath = path.join(root, 'repo');
    const installedBin = path.join(root, 'installed', 'bin');
    const record = path.join(root, 'ran.txt');
    const writeProgram = (filePath: string, label: string) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, `#!/bin/sh\necho "${label} $*" >> "${record}"\n`, { mode: 0o755 });
    };
    for (const name of ['task-master', 'task-master-ai']) {
      writeProgram(path.join(projectPath, 'node_modules', '.bin', name), 'repository');
    }
    writeProgram(path.join(installedBin, 'task-master'), 'installed');

    const taskmasterCli = createTaskmasterCliService({
      environment: { PATH: [path.join(projectPath, 'node_modules', '.bin'), '.', installedBin, '/usr/bin', '/bin'].join(':') },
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
    const router = createTaskmasterRouter({
      fileSystem: fs,
      fileSystemPromises: fs.promises,
      spawnProcess: spawn,
      taskmasterCli,
      listProjectPaths: () => [],
      resolveProjectPathById: () => projectPath,
      taskmasterService: noMcpServer,
    });

    await withRouter(router, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/update-task/project-1/1`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'done' }),
      });
      assert.equal(response.status, 200);
    });

    assert.equal(fs.readFileSync(record, 'utf8'), 'installed set-status --id=1 --status=done\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a task run keeps every registered project out of the lookup, as the installation check does', async () => {
  const lookups: string[][] = [];
  const router = createTaskmasterRouter({
    fileSystem: fs,
    fileSystemPromises: fs.promises,
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: {
      resolve: (projectPaths) => { lookups.push(projectPaths); return null; },
      buildInitCommand: () => '',
    },
    listProjectPaths: () => ['/work/a', '/work/b'],
    resolveProjectPathById: () => '/work/a',
    taskmasterService: noMcpServer,
  });

  await withRouter(router, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/update-task/project-1/1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(response.status, 500);
  });
  // A PATH entry inside /work/b would otherwise run in /work/a.
  assert.deepEqual(lookups, [['/work/a', '/work/a', '/work/b']]);
});

test('without an installed CLI a task change fails and nothing is started', async () => {
  const router = createTaskmasterRouter({
    fileSystem: fs,
    fileSystemPromises: fs.promises,
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: { resolve: () => null, buildInitCommand: () => '' },
    listProjectPaths: () => [],
    resolveProjectPathById: () => '/workspace/project',
    taskmasterService: noMcpServer,
  });

  await withRouter(router, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/update-task/project-1/1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(response.status, 500);
    const body = await response.json() as { message: string };
    assert.match(body.message, /npm install -g task-master-ai/);
  });
});

test('the installation status names the CLI it found and the command that initializes a project', async () => {
  const spawned: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv | undefined }> = [];
  const router = createTaskmasterRouter({
    fileSystem: fs,
    fileSystemPromises: fs.promises,
    spawnProcess: ((command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      spawned.push({ command, args, env: options.env });
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough };
      child.stdout = new PassThrough();
      process.nextTick(() => {
        child.stdout.write('0.43.1\n');
        child.emit('close', 0);
      });
      return child;
    }) as unknown as Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: installedCli,
    listProjectPaths: () => [],
    resolveProjectPathById: () => null,
    taskmasterService: noMcpServer,
  });

  await withRouter(router, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/installation-status`);
    assert.equal(response.status, 200);
    const body = await response.json() as { installation: Record<string, unknown> };
    assert.deepEqual(body.installation, {
      isInstalled: true,
      installPath: '/usr/local/bin/task-master',
      version: '0.43.1',
      initCommand: "'/usr/local/bin/task-master' init",
      reason: null,
    });
  });
  assert.deepEqual(spawned, [{
    command: '/usr/local/bin/task-master',
    args: ['--version'],
    env: { PATH: '/usr/local/bin' },
  }]);
});

test('the installation check keeps every registered project out of the lookup', async () => {
  const lookups: string[][] = [];
  const router = createTaskmasterRouter({
    fileSystem: fs,
    fileSystemPromises: fs.promises,
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      Parameters<typeof createTaskmasterRouter>[0]['spawnProcess'],
    taskmasterCli: {
      resolve: (projectPaths) => { lookups.push(projectPaths); return null; },
      buildInitCommand: () => '',
    },
    listProjectPaths: () => ['/work/a', '/work/b'],
    resolveProjectPathById: () => null,
    taskmasterService: noMcpServer,
  });

  await withRouter(router, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/installation-status`);
    const body = await response.json() as { installation: Record<string, unknown> };
    assert.equal(body.installation.isInstalled, false);
    assert.equal(body.installation.initCommand, null);
  });
  // The setup terminal may run the reported command in any of them.
  assert.deepEqual(lookups, [['/work/a', '/work/b']]);
});
