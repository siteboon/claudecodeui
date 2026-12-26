import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import { confirmSendAck, expectSendAck, OVERDUE_SEND_TTL_MS } from '@/modules/chat/utils/sendAcks';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.runAllTimers(); vi.useRealTimers(); });

const lose = (id: string, log: string[]) => {
  expectSendAck(id, () => ({
    onConfirmed: () => { log.push(`confirmed ${id}`); },
    onForgotten: () => { log.push(`forgotten ${id}`); },
  }), 10);
  vi.advanceTimersByTime(10);
};

test('an overdue send is told once what became of it', () => {
  const log: string[] = [];
  lose('late', log);
  confirmSendAck('late');
  confirmSendAck('late');
  lose('lost', log);
  vi.advanceTimersByTime(OVERDUE_SEND_TTL_MS);
  confirmSendAck('lost');
  assert.deepEqual(log, ['confirmed late', 'forgotten lost']);
});

test('only the latest overdue sends are kept, with the files they hold', () => {
  const log: string[] = [];
  for (let index = 0; index < 21; index += 1) lose(`send-${index}`, log);
  assert.deepEqual(log, ['forgotten send-0']);
});

test('a repeat under the same id ends the earlier wait silently', () => {
  const log: string[] = [];
  lose('again', log);
  expectSendAck('again', () => undefined, 10);
  confirmSendAck('again');
  vi.advanceTimersByTime(OVERDUE_SEND_TTL_MS);
  assert.deepEqual(log, []);
});
