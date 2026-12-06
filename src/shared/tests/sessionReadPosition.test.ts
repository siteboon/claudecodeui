import { beforeEach, expect, test } from 'vitest';

import type { ChatMessage } from '@/shared/types';
import {
  findFirstUnreadResponse, getSessionReadPosition, markResponsesRead,
  readPositionNeedsOlderMessages, startSessionReadTracking,
} from '@/shared/utils';

const session = 'conversation';
const question: ChatMessage = { type: 'assistant', responseKind: 'question', content: 'Which file?', timestamp: 140 };
const answer: ChatMessage = { type: 'assistant', responseKind: 'answer', content: 'The file exists.', timestamp: 140 };
const rows: ChatMessage[] = [
  { type: 'user', content: 'Find the file', timestamp: 100 },
  { type: 'assistant', content: 'Looking now', timestamp: 120 },
  question, answer,
];

beforeEach(() => localStorage.clear());

test('begins at the first unattended update and only advances through answers or questions', () => {
  startSessionReadTracking(session, 99);
  startSessionReadTracking(session, 145);
  const start = getSessionReadPosition(session)!;
  expect(findFirstUnreadResponse(rows, start)).toBe(2);
  markResponsesRead(session, rows, 1);
  expect(getSessionReadPosition(session)).toEqual(start);
  markResponsesRead(session, rows, 2);
  const first = getSessionReadPosition(session)!;
  expect(findFirstUnreadResponse(rows, first)).toBe(3);
  markResponsesRead(session, rows, 3);
  markResponsesRead(session, rows, 2);
  expect(findFirstUnreadResponse(rows, getSessionReadPosition(session)!)).toBe(-1);
  expect(JSON.stringify(getSessionReadPosition(session))).not.toContain('Which file?');
});

test('reconnect matches a stable ID even after history replaces the live row timestamp', () => {
  const live = { ...answer, responseId: 'stable', timestamp: 400 };
  markResponsesRead(session, [live], 0);
  const persisted = [{ ...live, timestamp: 350 }, { ...question, timestamp: 380 }];
  const read = getSessionReadPosition(session)!;
  expect(findFirstUnreadResponse(persisted, read)).toBe(1);
  expect(readPositionNeedsOlderMessages(persisted, read)).toBe(false);
  markResponsesRead(session, persisted, 1);
  expect(findFirstUnreadResponse(persisted, getSessionReadPosition(session)!)).toBe(-1);
  markResponsesRead(session, [live], 0);
  expect(findFirstUnreadResponse(persisted, getSessionReadPosition(session)!)).toBe(-1);
});

test('a repeated answer in the next turn stays unread when timestamps shift and ids are unavailable', () => {
  markResponsesRead(session, rows, 3);
  const read = getSessionReadPosition(session)!;
  const newerRows = [
    ...rows.slice(0, 3), { ...answer, timestamp: 145 },
    { type: 'user', content: 'Check the other path', timestamp: 150 },
    { ...answer, timestamp: 155 },
  ];
  expect(findFirstUnreadResponse(newerRows, read)).toBe(5);
  expect(readPositionNeedsOlderMessages(newerRows.slice(4), read)).toBe(true);
});

test('an ordinary first visit sets a baseline, including when history is empty', () => {
  markResponsesRead(session, rows, rows.length - 1);
  expect(findFirstUnreadResponse(rows, getSessionReadPosition(session)!)).toBe(-1);
  expect(getSessionReadPosition('empty')).toBeNull();
  markResponsesRead('empty', [], -1);
  expect(getSessionReadPosition('empty')?.throughTime).toBeGreaterThan(0);
});

test('reads the latest position written by another tab to this session only', () => {
  startSessionReadTracking('another', 10);
  expect(getSessionReadPosition(session)).toBeNull();
  startSessionReadTracking(session, 11);
  localStorage.setItem('cloudcli:session-read:v1:conversation', JSON.stringify({ throughTime: 200 }));
  expect(getSessionReadPosition(session)?.throughTime).toBe(200);
  expect(getSessionReadPosition('another')?.throughTime).toBe(10);
});
