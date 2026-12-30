import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { getDesktopUserAgent } from '@/modules/browser-use/browser-use.service.js';

test('the Chromium version is read once, without blocking the server', { skip: process.platform === 'win32' }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-user-agent-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const chromium = path.join(directory, 'chromium');
  const calls = path.join(directory, 'calls');
  const install = (body: string) => fs.writeFileSync(chromium, `#!/bin/sh\necho call >> "${calls}"\n${body}\n`, { mode: 0o755 });

  // A probe that fails keeps the default user agent and is tried again.
  install('exit 1');
  assert.equal(await getDesktopUserAgent(chromium), null);

  install('sleep 0.3; echo "Google Chrome for Testing 161.0.8219.4"');
  fs.rmSync(calls);
  let timerRan = false;
  setTimeout(() => { timerRan = true; }, 20);
  const userAgents = await Promise.all([getDesktopUserAgent(chromium), getDesktopUserAgent(chromium)]);

  assert.equal(timerRan, true);
  assert.match(userAgents[0] ?? '', /Chrome\/161\.0\.0\.0 Safari/);
  assert.equal(userAgents[1], userAgents[0]);
  assert.equal(await getDesktopUserAgent(chromium), userAgents[0]);
  assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 1);
});
