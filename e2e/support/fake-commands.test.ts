// Checks that a fake still runs as a command when the checkout sits in a
// folder whose name the shell would read something into.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { writeFakeCommands } from './fake-commands.js';

const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-commands-test-'));

after(() => {
  fs.rmSync(scratchDirectory, { recursive: true, force: true });
});

test('a fake runs as a command, with its arguments, from a folder named with quotes, a dollar sign and backticks', () => {
  // Every character here means something to a shell between double quotes, or ends them.
  const checkout = path.join(scratchDirectory, 'it\'s "$HOME" `pwd` here');
  fs.mkdirSync(checkout);
  const fakeFile = path.join(checkout, 'fake.mjs');
  fs.writeFileSync(fakeFile, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  const commandsDirectory = path.join(scratchDirectory, 'bin');

  writeFakeCommands(commandsDirectory, { 'fake-agent': fakeFile });
  const run = spawnSync(path.join(commandsDirectory, 'fake-agent'), ['--resume', 'two words'], { encoding: 'utf8' });

  assert.equal(run.stderr, '');
  assert.deepEqual(JSON.parse(run.stdout), ['--resume', 'two words']);
});
