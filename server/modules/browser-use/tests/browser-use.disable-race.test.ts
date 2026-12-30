import assert from 'node:assert/strict';
import Module from 'node:module';
import test from 'node:test';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';
import { appConfigDb } from '@/modules/database/index.js';

type ModuleLoader = { _load: (request: string, ...rest: unknown[]) => unknown };

test('a browser that finishes starting after the tools were disabled is closed', async (t) => {
  let enabled = true;
  t.mock.method(appConfigDb, 'get', () => JSON.stringify({ enabled }));

  const closed: string[] = [];
  const context = {
    newPage: async () => ({}),
    close: async () => { closed.push('context'); },
  };
  const browser = {
    newContext: async () => context,
    close: async () => { closed.push('browser'); },
  };
  const playwright = {
    chromium: {
      // Any program that answers `--version` will do.
      executablePath: () => process.execPath,
      launch: async () => {
        // The user turns the tools off while Chromium is starting.
        enabled = false;
        await browserUseService.stopAllSessions();
        return browser;
      },
    },
  };
  const loader = Module as unknown as ModuleLoader;
  const load = loader._load;
  t.mock.method(loader, '_load', function (this: unknown, request: string, ...rest: unknown[]) {
    return request === 'playwright' ? playwright : load.call(this, request, ...rest);
  });

  await assert.rejects(browserUseService.createAgentSession(), /disabled/i);
  assert.deepEqual(closed, ['context', 'browser']);
  assert.deepEqual(await browserUseService.listSessions(), []);
});
