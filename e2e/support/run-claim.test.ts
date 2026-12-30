// Checks the claim that keeps two end-to-end runs out of one checkout, with
// real processes: the claim tells a run that is going on from one that was
// killed by asking whether its processes still exist.

import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { claimRun } from './run-claim.js';

const scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'run-claim-test-'));
const started: ChildProcess[] = [];
const withTimeout = { timeout: 30_000 };

after(async () => {
  await Promise.all(started.map(end));
  fs.rmSync(scratchDirectory, { recursive: true, force: true });
});

/** An empty folder for the claims of one test. */
function claimsDirectory() {
  return fs.mkdtempSync(path.join(scratchDirectory, 'claims-'));
}

/** A process that runs until it is ended, standing in for a launcher or its server. */
function startProcess(script = 'setInterval(() => {}, 1000)', nodeArguments: string[] = []) {
  const child = spawn(process.execPath, [...nodeArguments, '--eval', script], { stdio: ['pipe', 'pipe', 'inherit'] });
  started.push(child);
  return child;
}

async function end(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill();
    await once(child, 'exit');
  }
}

/** The id of a process that has ended, as a killed run leaves it in its claim. */
async function idOfEndedProcess() {
  const child = startProcess('');
  await once(child, 'exit');
  return child.pid as number;
}

test('a run is refused while another one is going on, and is told which process that is', withTimeout, async () => {
  const directory = claimsDirectory();
  const otherRun = startProcess();
  claimRun(directory, otherRun.pid);

  assert.throws(() => claimRun(directory), new RegExp(`process ${otherRun.pid} is still running`));
  // The refused run leaves nothing behind that would keep a third one out.
  assert.deepEqual(fs.readdirSync(directory), [String(otherRun.pid)]);
});

test('the refusal names the file to delete, for when the process it found is not a test run', withTimeout, async () => {
  const directory = claimsDirectory();
  const otherRun = startProcess();
  claimRun(directory, otherRun.pid);

  assert.throws(() => claimRun(directory), (error: Error) => error.message.includes(path.join(directory, String(otherRun.pid))));
});

test('a run starts once the run before it has released the checkout', withTimeout, async () => {
  const directory = claimsDirectory();
  const otherRun = startProcess();
  claimRun(directory, otherRun.pid).release();

  claimRun(directory);

  assert.deepEqual(fs.readdirSync(directory), [String(process.pid)]);
});

test('a run starts after one that was killed, and clears away what that one left', withTimeout, async () => {
  const directory = claimsDirectory();
  const killedRun = await idOfEndedProcess();
  claimRun(directory, killedRun);

  claimRun(directory);

  assert.deepEqual(fs.readdirSync(directory), [String(process.pid)]);
});

test('a run is refused while the server of a killed run is still going', withTimeout, async () => {
  const directory = claimsDirectory();
  const killedLauncher = await idOfEndedProcess();
  const itsServer = startProcess();
  claimRun(directory, killedLauncher).add(itsServer.pid as number);

  assert.throws(() => claimRun(directory), new RegExp(`process ${itsServer.pid} is still running`));

  await end(itsServer);
  claimRun(directory);
});

test('a run that was given the number of a killed launcher is refused while that launcher\'s server is still going', withTimeout, async () => {
  const directory = claimsDirectory();
  const itsServer = startProcess();
  // The claim of the killed run, under the number this process has now.
  claimRun(directory, process.pid).add(itsServer.pid as number);
  const claimFile = path.join(directory, String(process.pid));
  const leftByKilledRun = fs.readFileSync(claimFile, 'utf8');

  assert.throws(
    () => claimRun(directory),
    (error: Error) => error.message.includes(`process ${itsServer.pid} is still running`) && error.message.includes(claimFile),
  );
  // The claim still names the server, so no other run starts next to it either.
  assert.equal(fs.readFileSync(claimFile, 'utf8'), leftByKilledRun);

  await end(itsServer);
  claimRun(directory);
});

test('of several runs that start at the same moment, no two go on', withTimeout, async () => {
  const directory = claimsDirectory();
  const startAt = Date.now() + 3_000;
  // Each waits for the same moment, claims, says how that went, and lives on
  // until its input closes, as a run that goes on would.
  const contender = `
    const { claimRun } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'run-claim.ts')).href)});
    while (Date.now() < ${startAt}) {}
    try {
      claimRun(${JSON.stringify(directory)});
      console.log('goes on');
    } catch (error) {
      console.log(/is still running/.test(error.message) ? 'refused' : error.stack);
    }
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
  `;
  const contenders = Array.from({ length: 6 }, () => startProcess(contender, ['--import', 'tsx', '--input-type=module']));

  const outcomes = await Promise.all(
    contenders.map(async (child) => {
      const [said] = await once(child.stdout!, 'data');
      return String(said).trim();
    }),
  );

  assert.deepEqual(outcomes.filter((outcome) => outcome !== 'goes on' && outcome !== 'refused'), []);
  assert.ok(outcomes.filter((outcome) => outcome === 'goes on').length <= 1, `More than one run went on: ${outcomes.join(', ')}`);
});
