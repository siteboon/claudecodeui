import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { readTimeoutMsFromEnv } from '@/shared/utils.js';

const NAME = 'EXAMPLE_TIMEOUT_MS';
const DEFAULT_MS = 30 * 60 * 1000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** Reads EXAMPLE_TIMEOUT_MS from a private env and collects the warnings. */
function read(t: TestContext, value: string | undefined) {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const env: NodeJS.ProcessEnv = value === undefined ? {} : { [NAME]: value };
  const timeoutMs = readTimeoutMsFromEnv(NAME, DEFAULT_MS, env);
  return {
    timeoutMs,
    warnings: warn.mock.calls.map((call) => String(call.arguments[0])),
  };
}

test('an unset or blank variable gives the default without a warning', (t) => {
  for (const value of [undefined, '', '   ']) {
    const { timeoutMs, warnings } = read(t, value);
    assert.equal(timeoutMs, DEFAULT_MS);
    assert.deepEqual(warnings, []);
  }
});

test('a whole number of milliseconds is used as given', (t) => {
  assert.equal(read(t, '7200000').timeoutMs, 7_200_000);
  assert.equal(read(t, ' 1500 ').timeoutMs, 1500);
});

test('0 is kept, so the caller can treat it as no limit', (t) => {
  const { timeoutMs, warnings } = read(t, '0');
  assert.equal(timeoutMs, 0);
  assert.deepEqual(warnings, []);
});

test('a value that is not a whole number gives the default with a warning', (t) => {
  for (const value of ['30m', '-1', '1.5', '1e6', 'abc', '100abc']) {
    const { timeoutMs, warnings } = read(t, value);
    assert.equal(timeoutMs, DEFAULT_MS, `value ${value}`);
    assert.equal(warnings.length, 1, `value ${value}`);
    assert.match(warnings[0], new RegExp(`Ignoring ${NAME}=`));
  }
});

test('a value past the Node.js timer limit is capped with a warning', (t) => {
  const { timeoutMs, warnings } = read(t, String(MAX_TIMER_DELAY_MS + 1));
  assert.equal(timeoutMs, MAX_TIMER_DELAY_MS);
  assert.equal(warnings.length, 1);

  assert.equal(read(t, String(MAX_TIMER_DELAY_MS)).timeoutMs, MAX_TIMER_DELAY_MS);
});

test('process.env is read when no env is passed', (t) => {
  const previous = process.env[NAME];
  t.after(() => {
    if (previous === undefined) {
      delete process.env[NAME];
    } else {
      process.env[NAME] = previous;
    }
  });

  process.env[NAME] = '60000';
  assert.equal(readTimeoutMsFromEnv(NAME, DEFAULT_MS), 60_000);
});
