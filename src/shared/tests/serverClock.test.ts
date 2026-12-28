import assert from 'node:assert/strict';

import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import { noteServerTime, resetServerClock, serverNowIso, toServerTimeMs } from '@/shared/serverClock';

const BROWSER_NOW = Date.parse('2026-09-19T12:01:00.000Z');

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BROWSER_NOW);
  resetServerClock();
});

afterEach(() => {
  vi.useRealTimers();
  resetServerClock();
});

describe('serverClock', () => {
  it('reads the browser clock until the server time has been measured', () => {
    assert.equal(toServerTimeMs(BROWSER_NOW), BROWSER_NOW);
    assert.equal(serverNowIso(), '2026-09-19T12:01:00.000Z');
  });

  it('moves browser times back when the browser clock runs ahead', () => {
    noteServerTime('2026-09-19T12:00:00.000Z');

    assert.equal(serverNowIso(), '2026-09-19T12:00:00.000Z');
    assert.equal(toServerTimeMs(BROWSER_NOW + 5_000), Date.parse('2026-09-19T12:00:05.000Z'));
  });

  it('moves browser times forward when the browser clock runs behind', () => {
    noteServerTime('2026-09-19T12:07:00.000Z');

    assert.equal(serverNowIso(), '2026-09-19T12:07:00.000Z');
  });

  it('leaves clocks that agree within the trip time alone', () => {
    // 800ms "behind" is what a slow link looks like, not a wrong clock.
    noteServerTime('2026-09-19T12:00:59.200Z');

    assert.equal(serverNowIso(), '2026-09-19T12:01:00.000Z');
  });

  it('follows a clock that is corrected while the page is open', () => {
    noteServerTime('2026-09-19T12:00:00.000Z');
    // Time sync kicks in on the browser's machine: the next ack agrees with it.
    noteServerTime('2026-09-19T12:01:00.000Z');

    assert.equal(serverNowIso(), '2026-09-19T12:01:00.000Z');
  });

  it('ignores a frame without a usable timestamp', () => {
    noteServerTime('2026-09-19T12:00:00.000Z');
    noteServerTime(undefined);
    noteServerTime('not a date');

    assert.equal(serverNowIso(), '2026-09-19T12:00:00.000Z');
  });
});
