import { beforeEach, expect, test, vi } from 'vitest';

import type { ChatMessage } from '@/shared/types';
import {
  carrySessionReadPosition, findFirstUnreadResponse, getSessionReadPosition, getSessionReadSnapshot, markResponsesRead,
  reconcileSessionReadPositionAfterEdit,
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

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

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

test('loads past the live timestamp to find a read anchor recorded earlier in history', () => {
  const live = { ...answer, responseId: 'read', timestamp: 100_000 };
  markResponsesRead(session, [live], 0);
  const position = getSessionReadPosition(session)!;
  const nextPage = [
    { ...rows[0], timestamp: 94_000 },
    { ...question, responseId: 'unread', timestamp: 95_000 },
  ];
  expect(readPositionNeedsOlderMessages(nextPage, position)).toBe(true);
  expect(readPositionNeedsOlderMessages([{ ...rows[0], timestamp: 70_000 }], position)).toBe(true);
  expect(readPositionNeedsOlderMessages([{ ...rows[0], timestamp: 69_999 }], position)).toBe(true);
  expect(readPositionNeedsOlderMessages(nextPage, { throughTime: 100_000 })).toBe(true);
  const history = [{ ...live, timestamp: 90_000 }, ...nextPage];
  expect(readPositionNeedsOlderMessages(history, position)).toBe(false);
  expect(findFirstUnreadResponse(history, position)).toBe(2);
});

test('keeps previously acknowledged timestamps read when the current anchor is missing', () => {
  const first = { ...answer, responseId: 'first', timestamp: 100_000 };
  const last = { ...question, responseId: 'last', timestamp: 90_000 };
  markResponsesRead(session, [first, last], 0);
  markResponsesRead(session, [first, last], 1);
  const position = getSessionReadPosition(session)!;
  expect(position).toMatchObject({ throughTime: 90_000, highWaterTime: 100_000 });
  expect(findFirstUnreadResponse([first], position)).toBe(-1);
  const next = { ...answer, responseId: 'next', timestamp: 101_000 };
  expect(findFirstUnreadResponse([first, next], position)).toBe(1);
  expect(findFirstUnreadResponse([first, last, { ...next, timestamp: 95_000 }], position)).toBe(2);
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
  expect(findFirstUnreadResponse([{ ...answer, timestamp: 100 }], getSessionReadPosition('empty')!)).toBe(0);
});

test('reads the latest position written by another tab to this session only', () => {
  startSessionReadTracking('another', 10);
  expect(getSessionReadPosition(session)).toBeNull();
  startSessionReadTracking(session, 11);
  localStorage.setItem('cloudcli:session-read:v1:conversation', JSON.stringify({ throughTime: 200 }));
  expect(getSessionReadPosition(session)?.throughTime).toBe(200);
  expect(getSessionReadPosition('another')?.throughTime).toBe(10);
});

test('a later identical reply cannot take the saved ordinal from a drifted reply', () => {
  const prompt = { ...rows[0], timestamp: 68_000 };
  const first = { ...answer, timestamp: 100_000 };
  const second = { ...answer, timestamp: 101_000 };
  markResponsesRead(session, [prompt, first, second], 1);
  const receipt = getSessionReadPosition(session)!;
  expect(receipt.anonymousPage).toBeUndefined();
  expect(findFirstUnreadResponse([prompt, first, second], receipt, true)).toBe(2);
  const changed = [prompt, { ...first, timestamp: 69_000 }, { ...second, timestamp: 100_000 }];
  expect(findFirstUnreadResponse(changed, receipt, true)).toBe(2);
});

test('an equal-time answer from a different turn cannot replace the read anchor', () => {
  const first = { ...answer, content: 'Done' };
  markResponsesRead(session, [rows[0], first], 1);
  const history = [
    rows[0], { ...first, timestamp: 135 },
    { ...rows[0], content: 'Another task', timestamp: 138 }, first,
  ];
  expect(findFirstUnreadResponse(history, getSessionReadPosition(session)!)).toBe(3);
});

test('a failed write preserves read progress when history shifts the clock backwards', () => {
  const sessionId = 'storage-quota';
  const live = { ...answer, responseId: 'a', timestamp: 400 };
  markResponsesRead(sessionId, [live], 0);
  const history = [
    { ...live, timestamp: 350 },
    { ...question, responseId: 'b', timestamp: 380 },
    { ...answer, responseId: 'c', timestamp: 390 },
  ];
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    markResponsesRead(sessionId, history, 1);
    expect(findFirstUnreadResponse(history, getSessionReadPosition(sessionId)!)).toBe(2);
  } finally {
    setItem.mockRestore();
  }
  // A second tab advances to C while retaining its own earlier clock.
  const otherTab = 'other-tab';
  markResponsesRead(otherTab, history, 2);
  localStorage.setItem(`cloudcli:session-read:v1:${sessionId}`, JSON.stringify(getSessionReadPosition(otherTab)));
  const adopted = getSessionReadPosition(sessionId, history)!;
  expect(adopted).toMatchObject({ responseId: 'c', highWaterTime: 400 });
  expect(findFirstUnreadResponse([live], getSessionReadPosition(sessionId)!)).toBe(-1);
  expect(findFirstUnreadResponse([...history, { ...question, timestamp: 395 }], adopted)).toBe(3);
  markResponsesRead(sessionId, history, 2);
  expect(JSON.parse(localStorage.getItem(`cloudcli:session-read:v1:${sessionId}`)!)).toMatchObject({
    responseId: 'c', highWaterTime: 400,
  });
});

test('repeated prompts with the same answer still identify the original user turn', () => {
  const prompt = { ...rows[0], content: 'Continue' };
  const response = { ...answer, content: 'Done' };
  markResponsesRead(session, [prompt, response], 1);
  const position = getSessionReadPosition(session)!;
  const history = [prompt, { ...response, timestamp: 135 }, { ...prompt, timestamp: 138 }, response];
  expect(findFirstUnreadResponse(history, position)).toBe(3);
  expect(readPositionNeedsOlderMessages(history.slice(2), position)).toBe(true);
  const previousPage = [{ ...rows[1], timestamp: -30_000 }, ...history];
  expect(readPositionNeedsOlderMessages(previousPage, position)).toBe(true);
});

test('keeps a later repeated answer unread when its prompt happens to match the old clock', () => {
  const prompt = { ...rows[0], content: 'Status?', timestamp: 12_000 };
  const response = { ...answer, content: 'Ready', timestamp: 13_000 };
  markResponsesRead(session, [prompt, response], 1);
  const position = getSessionReadPosition(session)!;
  const next = [prompt, { ...response, timestamp: 17_000 }];
  const history = [{ ...prompt, timestamp: 10_000 }, { ...response, timestamp: 11_000 }, ...next];
  expect(readPositionNeedsOlderMessages(next, position)).toBe(true);
  expect(findFirstUnreadResponse(history, position)).toBe(3);
});

test('does not skip an identical unread answer when the loaded page drops part of a timestamp tie', () => {
  const seen = { ...answer, content: 'Done' };
  markResponsesRead(session, [question, seen, seen], 1);
  const position = getSessionReadPosition(session)!;
  expect(findFirstUnreadResponse([seen, seen], position)).toBe(0);
});

test('keeps unsaved progress when a different tab writes a position whose transcript order is unknown', () => {
  const sessionId = 'ambiguous-storage-order';
  const newestClock = { ...answer, responseId: 'z', timestamp: 300 };
  const earlier = { ...question, responseId: 'b', timestamp: 200 };
  const later = { ...answer, responseId: 'a', timestamp: 100 };
  const messages = [newestClock, earlier, later];
  markResponsesRead(sessionId, messages, 0);
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    markResponsesRead(sessionId, messages, 2);
  } finally {
    setItem.mockRestore();
  }
  markResponsesRead('stale-tab', messages, 0);
  markResponsesRead('stale-tab', messages, 1);
  localStorage.setItem(`cloudcli:session-read:v1:${sessionId}`, JSON.stringify(getSessionReadPosition('stale-tab')));
  const key = `cloudcli:session-read:v1:${sessionId}`;
  expect(getSessionReadPosition(sessionId, [earlier])?.responseId).toBe('a');
  markResponsesRead(sessionId, [later], 0);
  expect(JSON.parse(localStorage.getItem(key)!).responseId).toBe('b');
  expect(getSessionReadPosition(sessionId, messages)?.responseId).toBe('a');
  markResponsesRead(sessionId, messages, 2);
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ responseId: 'a', highWaterTime: 300 });
});

function queueReceiptTransactions() {
  const queue: Array<() => void> = [];
  const get = vi.fn((_key: string) => ({ set onsuccess(callback: () => void) { queue.push(callback); } }));
  const database = { transaction: () => ({ objectStore: () => ({ get }) }), close: vi.fn() };
  vi.stubGlobal('indexedDB', {
    open: () => ({ result: database, set onsuccess(callback: () => void) { callback(); } }),
  });
  return { queue, get };
}

test('serializes baseline and receipt writes per session and rechecks queued progress', () => {
  const { queue, get } = queueReceiptTransactions();
  try {
    startSessionReadTracking(session, 99);
    markResponsesRead(session, rows, 3);
    markResponsesRead(session, rows, 2);
    expect(getSessionReadPosition(session)).toEqual({ throughTime: 99 });
    expect(localStorage.getItem('cloudcli:session-read:v1:conversation')).toBeNull();
    expect(get.mock.calls.map(([key]) => key)).toEqual(Array(3).fill(session));
    for (const run of queue) run();
    expect(findFirstUnreadResponse(rows, getSessionReadPosition(session)!)).toBe(-1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('recovers a queued unattended baseline from the same browser tab after reload', async () => {
  const id = 'baseline-reloaded-before-transaction';
  const { queue } = queueReceiptTransactions();
  try {
    startSessionReadTracking(id, 100);
    expect(localStorage.getItem(`cloudcli:session-read:v1:${id}`)).toBeNull();
    vi.resetModules();
    const reopened = await import('@/shared/utils');
    expect(reopened.getSessionReadPosition(id)).toEqual({ throughTime: 100 });
    queue[0]();
    expect(sessionStorage.getItem(`cloudcli:pending-read-baseline:v1:${id}`)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an ordinary queued viewport can advance a concurrent time-only baseline it rechecks', () => {
  const id = 'concurrent-time-only-viewport';
  const reply = { ...answer, timestamp: 110, responseId: 'visible-answer' };
  const { queue } = queueReceiptTransactions();
  try {
    markResponsesRead(id, [reply], 0, undefined, {
      hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
    });
    localStorage.setItem(`cloudcli:session-read:v1:${id}`, JSON.stringify({ throughTime: 100 }));
    queue[0]();
    expect(getSessionReadPosition(id)?.responseId).toBe(reply.responseId);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('carries an earlier baseline through an alias change without replacing an identified receipt', () => {
  const { queue } = queueReceiptTransactions();
  try {
    startSessionReadTracking('alias', 100);
    queue.shift()?.();
    carrySessionReadPosition('alias', 'destination');
    localStorage.setItem('cloudcli:session-read:v1:destination', JSON.stringify({ throughTime: 200 }));
    queue.shift()?.();
    expect(getSessionReadPosition('destination')).toEqual({ throughTime: 100 });

    carrySessionReadPosition('alias', 'advanced-destination');
    const later = { throughTime: 200, responseId: 'already-read' };
    localStorage.setItem('cloudcli:session-read:v1:advanced-destination', JSON.stringify(later));
    queue.shift()?.();
    expect(getSessionReadPosition('advanced-destination')).toEqual(later);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a queued search does not replace stored progress if storage becomes unreadable', () => {
  const id = 'search-storage-read-failure';
  const key = `cloudcli:session-read:v1:${id}`;
  localStorage.setItem(key, JSON.stringify({ throughTime: 100 }));
  const { queue } = queueReceiptTransactions();
  try {
    const history = [{ ...answer, timestamp: 110 }, { ...question, timestamp: 120 }];
    const jump = getSessionReadSnapshot(id);
    markResponsesRead(id, history, 1, jump, {
      hasMore: false, visibleIndices: new Set([1]), isCurrent: () => true,
    });
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage read failed'); });
    try {
      queue[0]();
    } finally {
      read.mockRestore();
    }
    expect(getSessionReadPosition(id)).toEqual({ throughTime: 100 });
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an older queued viewport cannot overwrite another tab’s later same-time receipt', () => {
  const first = { ...answer, responseId: 'view-first', timestamp: 110 };
  const second = { ...answer, responseId: 'tab-second', timestamp: 110 };
  const key = `cloudcli:session-read:v1:${session}`;
  const { queue } = queueReceiptTransactions();
  try {
    markResponsesRead(session, [first], 0, undefined, {
      hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
    });
    localStorage.setItem(key, JSON.stringify({ responseId: second.responseId, throughTime: second.timestamp }));
    queue[0]();
    expect(getSessionReadPosition(session)?.responseId).toBe(second.responseId);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('an invalid answer timestamp cannot outrank the usable read anchor', () => {
  markResponsesRead(session, [rows[0], answer], 1);
  const history = [rows[0], { ...answer, timestamp: 'invalid' }, { ...answer, timestamp: 141 },
    { ...question, timestamp: 145 }];
  expect(findFirstUnreadResponse(history, getSessionReadPosition(session)!)).toBe(3);
});

test('uses the same ordinal within a native turn after an older page prepends a tied response', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'known-turn' };
  const history = [prompt, answer, { ...rows[1], timestamp: 141 }, answer];
  markResponsesRead(session, history, 3);
  const saved = getSessionReadPosition(session)!;
  expect(saved.turnResponseOrdinal).toBe(2);
  const unread = { ...question, timestamp: 142 };
  expect(findFirstUnreadResponse([answer, ...history, unread], saved)).toBe(5);
});

test('acknowledges a valid answer before an endpoint with a malformed timestamp', () => {
  markResponsesRead(session, [answer, { ...question, timestamp: 'invalid' }], 1);
  expect(getSessionReadPosition(session)?.throughTime).toBe(140);
});

test.each([null, '{invalid'])('retries an unsaved response with prior stored value %s', (storedValue) => {
  const sessionId = `recovering-storage-${storedValue ?? 'empty'}`;
  const key = `cloudcli:session-read:v1:${sessionId}`;
  const history = [{ ...answer, responseId: 'answer' }];
  if (storedValue !== null) localStorage.setItem(key, storedValue);
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    markResponsesRead(sessionId, history, 0);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('answer');
  } finally {
    storage.mockRestore();
  }
  markResponsesRead(sessionId, history, 0);
  expect(JSON.parse(localStorage.getItem(`cloudcli:session-read:v1:${sessionId}`)!).responseId).toBe('answer');
});

test('leaves an answer at a prompt-only baseline timestamp unread until viewed', () => {
  const prompt = { ...rows[0], timestamp: 140 };
  markResponsesRead(session, [prompt], 0);
  expect(findFirstUnreadResponse([prompt, answer], getSessionReadPosition(session)!)).toBe(1);
  markResponsesRead(session, [prompt, answer], 1);
  expect(findFirstUnreadResponse([prompt, answer], getSessionReadPosition(session)!)).toBe(-1);
});

test('does not overwrite an identified receipt with a stale page on a different clock', () => {
  const saved = { ...answer, responseId: 'later', timestamp: 10_000 };
  markResponsesRead(session, [saved], 0);
  const stale = { ...answer, responseId: 'earlier', timestamp: 20_000 };
  markResponsesRead(session, [stale], 0);
  expect(getSessionReadPosition(session)?.responseId).toBe('later');
  const latest = { ...answer, responseId: 'latest', timestamp: 12_000 };
  markResponsesRead(session, [{ ...stale, timestamp: 9_000 }, saved, latest], 2);
  expect(getSessionReadPosition(session)?.responseId).toBe('latest');
});

test('preserves a tied native-turn ordinal when both history timestamps shift together', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'shifted-turn' };
  const first = { ...question, timestamp: 1_400 };
  markResponsesRead(session, [prompt, first, first], 2);
  const history = [prompt, { ...first, timestamp: 1_300 }, { ...first, timestamp: 1_300 }, answer];
  expect(findFirstUnreadResponse(history, getSessionReadPosition(session)!)).toBe(3);
});

test('a delayed jump cannot overwrite a cursor advanced by another tab', () => {
  const seen = { ...answer, responseId: 'before-jump', timestamp: 10_000 };
  const later = { ...answer, responseId: 'other-tab', timestamp: 12_000 };
  markResponsesRead(session, [seen], 0);
  const entry = getSessionReadSnapshot(session);
  markResponsesRead(session, [seen, later], 1);
  const stale = { ...question, responseId: 'stale-jump', timestamp: 13_000 };
  markResponsesRead(session, [stale], 0, entry, {
    hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(session)?.responseId).toBe('other-tab');
});

test.each(['tracking', 'receipt'])('retries a failed baseline through %s without moving it', (path) => {
  const sessionId = `baseline-retry-${path}`;
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    startSessionReadTracking(sessionId, 100);
  } finally {
    storage.mockRestore();
  }
  if (path === 'tracking') startSessionReadTracking(sessionId, 200);
  else markResponsesRead(sessionId, [rows[0]], 0);
  expect(JSON.parse(localStorage.getItem(`cloudcli:session-read:v1:${sessionId}`)!)).toEqual({ throughTime: 100 });
});

test('locates a repeated reply within an identified turn when the later reply reuses its clock', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'native-turn', timestamp: 1_000 };
  const seen = { ...answer, content: 'Done', timestamp: 1_400 };
  const unread = { ...seen, timestamp: 1_500 };
  markResponsesRead(session, [prompt, seen, unread], 1);
  const position = getSessionReadPosition(session)!;
  const persisted = [prompt, { ...seen, timestamp: 1_300 }, { ...unread, timestamp: 1_400 }];
  expect(findFirstUnreadResponse(persisted, position)).toBe(2);
});

test('matches the acknowledged occurrence inside a loaded anonymous turn', () => {
  const prompt = { ...rows[0], timestamp: 1_000 };
  const reply = { ...answer, timestamp: 1_400 };
  const next = { ...question, timestamp: 1_500 };
  const transcript = [prompt, reply, { ...reply }, next];
  markResponsesRead(session, transcript, 2);
  const saved = getSessionReadPosition(session)!;
  expect(findFirstUnreadResponse(transcript, saved)).toBe(3);
  expect(findFirstUnreadResponse([prompt, { ...reply, timestamp: 1_300 },
    { ...reply, timestamp: 1_300 }, next], saved)).toBe(3);
  expect(findFirstUnreadResponse([{ ...prompt, timestamp: 900 }, { ...reply, timestamp: 1_300 },
    { ...reply, timestamp: 1_300 }, next], saved)).toBe(3);
  expect(readPositionNeedsOlderMessages(transcript.slice(2), saved)).toBe(true);
  expect(findFirstUnreadResponse(transcript.slice(2), saved)).toBe(1);
});

test('searches older history for a fully repeated anonymous prompt and answer', () => {
  const prompt = { ...rows[0], timestamp: 10_000 };
  const seen = { ...answer, timestamp: 11_000 };
  markResponsesRead(session, [prompt, seen], 1);
  const position = getSessionReadPosition(session)!;
  expect(readPositionNeedsOlderMessages([prompt, seen], position)).toBe(true);
  const history = [{ ...prompt, timestamp: 9_000 }, { ...seen, timestamp: 9_500 }, prompt, seen];
  expect(findFirstUnreadResponse(history, position)).toBe(3);
});

test('an unsaved cursor cannot mask a changed stored value during a jump', () => {
  const sessionId = 'masked-jump';
  const first = { ...answer, responseId: 'first', timestamp: 1_000 };
  const unsaved = { ...question, responseId: 'unsaved', timestamp: 2_000 };
  const other = { ...answer, responseId: 'other-tab', timestamp: 3_000 };
  markResponsesRead(sessionId, [first], 0);
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    markResponsesRead(sessionId, [first, unsaved], 1);
  } finally {
    storage.mockRestore();
  }
  const entry = getSessionReadSnapshot(sessionId);
  markResponsesRead('external-jump-tab', [first, unsaved, other], 2);
  const stored = JSON.stringify(getSessionReadPosition('external-jump-tab'));
  const key = `cloudcli:session-read:v1:${sessionId}`;
  localStorage.setItem(key, stored);
  markResponsesRead(sessionId, [{ ...answer, responseId: 'stale', timestamp: 4_000 }], 0, entry);
  expect(localStorage.getItem(key)).toBe(stored);
});

test('finds a newer identical answer after the first page started mid-turn', () => {
  const read = { ...answer, timestamp: 140 };
  const oldPrompt = { ...rows[0], timestamp: 100 };
  const newPrompt = { ...rows[0], content: 'Check the other folder', timestamp: 138 };
  markResponsesRead(session, [read], 0);
  const cursor = getSessionReadPosition(session)!;
  const transcript = [oldPrompt, { ...read, timestamp: 135 }, newPrompt, { ...read }];
  expect(findFirstUnreadResponse(transcript, cursor)).toBe(3);
  expect(readPositionNeedsOlderMessages(transcript.slice(2), cursor)).toBe(true);
  expect(findFirstUnreadResponse(transcript.slice(2), cursor)).toBe(1);
  markResponsesRead(session, transcript.slice(2), 1, getSessionReadSnapshot(session));
  expect(findFirstUnreadResponse(transcript.slice(2), getSessionReadPosition(session)!)).toBe(-1);
});

test('selects the next response that can receive a timestamp-backed receipt', () => {
  const read = { ...answer, responseId: 'earlier', timestamp: 140 };
  const invalid = { ...question, responseId: 'invalid', timestamp: 'invalid' };
  const unread = { ...answer, responseId: 'later', timestamp: 150 };
  const transcript = [read, invalid, unread];
  markResponsesRead(session, transcript, 0);
  expect(findFirstUnreadResponse(transcript, getSessionReadPosition(session)!)).toBe(2);
  markResponsesRead(session, transcript, 2);
  expect(findFirstUnreadResponse(transcript, getSessionReadPosition(session)!)).toBe(-1);
});

test('does not move a mid-turn receipt to a different tied reply on a partial page', () => {
  const read = { ...answer, content: 'Later', timestamp: 140 };
  const stale = { ...answer, content: 'Earlier', timestamp: 140 };
  markResponsesRead(session, [read], 0);
  const saved = getSessionReadPosition(session);
  markResponsesRead(session, [rows[0], stale], 1);
  expect(getSessionReadPosition(session)).toEqual(saved);
});

test('remembers the second identical reply when the prefix starts at the beginning of history', () => {
  const transcript = [answer, { ...answer }, { ...question, timestamp: 150 }];
  markResponsesRead(session, transcript, 1, undefined, { hasMore: false, isCurrent: () => true });
  const position = getSessionReadPosition(session)!;
  expect(findFirstUnreadResponse(transcript, position, true)).toBe(2);
  expect(findFirstUnreadResponse([...transcript, { ...answer, timestamp: 155 }], position, true)).toBe(2);
  const changedTail = [transcript[0], transcript[1], { ...transcript[2], content: 'Updated question' }];
  expect(findFirstUnreadResponse(changedTail, position, true)).toBe(2);

  const shiftedPage = [transcript[1], { ...answer }, transcript[2]];
  expect(readPositionNeedsOlderMessages(shiftedPage, position)).toBe(true);
  expect(findFirstUnreadResponse(shiftedPage, position)).toBe(0);
});

test('a legacy partial-page signature cannot hide a tied unread reply', () => {
  const transcript = [answer, { ...answer }];
  markResponsesRead(session, transcript, 0, undefined, { hasMore: false, isCurrent: () => true });
  const { anonymousPage, ...receipt } = getSessionReadPosition(session)!;
  const legacyReceipt = { ...receipt, anonymousPage: { ...anonymousPage, fromHistoryStart: undefined } };
  localStorage.setItem(`cloudcli:session-read:v1:${session}`, JSON.stringify(legacyReceipt));
  expect(findFirstUnreadResponse(transcript, getSessionReadPosition(session)!, true)).toBe(0);
  markResponsesRead(session, transcript, 0, undefined, { hasMore: false, isCurrent: () => true });
  expect(findFirstUnreadResponse(transcript, getSessionReadPosition(session)!, true)).toBe(1);
});

test('keeps the acknowledged turn across repeated anonymous prompts on the full transcript', () => {
  const history = [rows[0], answer, { ...rows[0], timestamp: 150 }, { ...answer, timestamp: 155 }, question];
  markResponsesRead(session, history, 3, undefined, { hasMore: false, isCurrent: () => true });
  expect(findFirstUnreadResponse(history, getSessionReadPosition(session)!, true)).toBe(4);
});

test('repairs malformed storage after a receipt could not be saved', () => {
  const id = 'repair-malformed';
  const key = `cloudcli:session-read:v1:${id}`;
  const transcript = [{ ...answer, responseId: 'before' }, { ...question, responseId: 'after' }];
  markResponsesRead(id, transcript, 0);
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    markResponsesRead(id, transcript, 1);
  } finally {
    storage.mockRestore();
  }
  localStorage.setItem(key, '{invalid');
  markResponsesRead(id, transcript, 1);
  expect(JSON.parse(localStorage.getItem(key)!).responseId).toBe('after');
});

test('acknowledges a tied reply in memory after a jump while storage reads are blocked', () => {
  const id = 'blocked-read-jump';
  const key = `cloudcli:session-read:v1:${id}`;
  const existing = JSON.stringify({ throughTime: 0 });
  localStorage.setItem(key, existing);
  const seen = { ...answer, content: 'First' };
  const unread = { ...answer, content: 'Second' };
  const storage = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('Storage unavailable', 'SecurityError');
  });
  try {
    markResponsesRead(id, [seen], 0);
    const entry = getSessionReadSnapshot(id);
    markResponsesRead(id, [unread], 0, entry, { hasMore: false, isCurrent: () => true });
    expect(findFirstUnreadResponse([unread], getSessionReadPosition(id)!, true)).toBe(-1);
  } finally {
    storage.mockRestore();
  }
  expect(localStorage.getItem(key)).toBe(existing);
  const transcript = [{ ...answer, responseId: 'other-tab', timestamp: 150 }];
  markResponsesRead('blocked-read-jump-external', transcript, 0);
  const otherTab = localStorage.getItem('cloudcli:session-read:v1:blocked-read-jump-external')!;
  localStorage.setItem(key, otherTab);
  markResponsesRead(id, [unread], 0);
  expect(localStorage.getItem(key)).toBe(otherTab);
});

test('ignores an invalid stored high-water time when finding unread responses', () => {
  localStorage.setItem('cloudcli:session-read:v1:invalid-high-water', JSON.stringify({
    throughTime: 100, highWaterTime: 'invalid',
  }));
  const position = getSessionReadPosition('invalid-high-water')!;
  expect(findFirstUnreadResponse(rows, position)).toBe(2);
});

test('loads more history for a stable question beyond the timestamp drift window', () => {
  const id = 'stable-question-anchor';
  const live = { ...question, responseId: 'native-question', timestamp: 100_000 };
  const persisted = { ...live, timestamp: 60_000 };
  const following = { ...answer, timestamp: 69_000 };
  markResponsesRead(id, [live], 0);
  const position = getSessionReadPosition(id)!;
  expect(readPositionNeedsOlderMessages([following], position)).toBe(true);
  expect(findFirstUnreadResponse([persisted, following], position)).toBe(1);
});

test('keeps searching past an anonymous fingerprint match whose earlier copy may lie outside the page', () => {
  const id = 'partial-repeated-answer';
  const old = { ...answer, timestamp: 140 };
  const persisted = { ...old, timestamp: 135 };
  const next = { ...old, timestamp: 139 };
  const partial = [{ ...rows[0], timestamp: 138 }, next];
  markResponsesRead(id, [old], 0);
  const position = getSessionReadPosition(id)!;
  expect(readPositionNeedsOlderMessages(partial, position)).toBe(true);
  expect(findFirstUnreadResponse([persisted, ...partial], position)).toBe(2);
});

test('ordinary viewport progress preserves an unseen external receipt and retries unchanged storage', () => {
  const first = { ...answer, responseId: 'viewport-first', timestamp: 1_000 };
  const failed = { ...question, responseId: 'viewport-unsaved', timestamp: 50_000 };
  const next = { ...answer, responseId: 'viewport-next', timestamp: 100_000 };
  const external = { ...question, responseId: 'viewport-external', timestamp: 150_000 };
  const viewport = { hasMore: true, isCurrent: () => true };
  const unchangedId = 'viewport-retry';
  const changedId = 'viewport-external-order';
  for (const id of [unchangedId, changedId]) markResponsesRead(id, [first], 0);
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    for (const id of [unchangedId, changedId]) {
      markResponsesRead(id, [first, failed], 1, undefined, viewport);
    }
  } finally {
    storage.mockRestore();
  }
  markResponsesRead(unchangedId, [first, failed], 1, undefined, viewport);
  expect(JSON.parse(localStorage.getItem(`cloudcli:session-read:v1:${unchangedId}`)!).responseId)
    .toBe(failed.responseId);

  const key = `cloudcli:session-read:v1:${changedId}`;
  const externalReceipt = JSON.stringify({ throughTime: external.timestamp, responseId: external.responseId });
  localStorage.setItem(key, externalReceipt);
  markResponsesRead(changedId, [failed, next], 1, undefined, viewport);
  expect(localStorage.getItem(key)).toBe(externalReceipt);
  markResponsesRead(changedId, [external, failed, next], 2, undefined, viewport);
  expect(JSON.parse(localStorage.getItem(key)!).responseId).toBe(next.responseId);
});

test('reanchors a missing receipt only after an edit is confirmed', async () => {
  const removed = { ...answer, responseId: 'removed', timestamp: 100_000 };
  const replacement = { ...question, responseId: 'replacement', timestamp: 105_000 };
  const history = [rows[0], replacement];
  markResponsesRead(session, [removed], 0);
  markResponsesRead(session, history, 1, undefined, { hasMore: true, isCurrent: () => true });
  expect(getSessionReadPosition(session)?.responseId).toBe('removed');
  markResponsesRead(session, history, 1, undefined, { hasMore: false, isCurrent: () => true });
  expect(getSessionReadPosition(session)?.responseId).toBe('removed');
  await reconcileSessionReadPositionAfterEdit(session, history, getSessionReadSnapshot(session), () => true);
  markResponsesRead(session, history, 1, undefined, { hasMore: false, isCurrent: () => true });
  expect(getSessionReadPosition(session)?.responseId).toBe('replacement');
});

test('reads contiguous visible endpoints after an edit removes the anchor', async () => {
  const removed = { ...answer, responseId: 'removed', timestamp: 100_000 };
  const first = { ...question, responseId: 'first-in-view', timestamp: 105_000 };
  const second = { ...answer, responseId: 'second-in-view', timestamp: 106_000 };
  markResponsesRead(session, [removed], 0);
  markResponsesRead(session, [first, second], 1, undefined, {
    hasMore: false, visibleIndices: new Set([1]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(session)?.responseId).toBe('removed');
  await reconcileSessionReadPositionAfterEdit(session, [first, second], getSessionReadSnapshot(session), () => true);
  markResponsesRead(session, [first, second], 1, undefined, {
    hasMore: false, visibleIndices: new Set([0, 1]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(session)?.responseId).toBe('second-in-view');
});

test('matches repeated replies with one scan and still prefers a later exact response ID', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'long-turn', timestamp: 1_000 };
  let reads = 0;
  const repeated: ChatMessage = {
    ...answer,
    timestamp: 1_400,
    get content() {
      reads++;
      return 'Done';
    },
  };
  const transcript = [prompt, ...Array.from({ length: 2_000 }, () => repeated)];
  markResponsesRead(session, transcript, 1_500);
  const receipt = getSessionReadPosition(session)!;
  reads = 0;
  expect(findFirstUnreadResponse(transcript, receipt)).toBe(1_501);
  expect(reads).toBeLessThanOrEqual(transcript.length);
  const withStableId = [...transcript, { ...repeated, responseId: 'exact' }, question];
  expect(findFirstUnreadResponse(withStableId, { ...receipt, responseId: 'exact' })).toBe(2_002);
});

test('ordinary viewport tracking advances only through contiguous visible replies', () => {
  const replies = [answer, question, { ...answer, timestamp: 141 }].map((row, index) => ({
    ...row, responseId: `visible-${index}`,
  }));
  markResponsesRead(session, replies, 0);
  const viewport = { hasMore: false, isCurrent: () => true };
  markResponsesRead(session, replies, 2, undefined, { ...viewport, visibleIndices: new Set([2]) });
  expect(getSessionReadPosition(session)?.responseId).toBe('visible-0');
  markResponsesRead(session, replies, 2, undefined, { ...viewport, visibleIndices: new Set([1, 2]) });
  expect(getSessionReadPosition(session)?.responseId).toBe('visible-2');
});

test('continues paging past an anonymous lookalike for a stable receipt ID', () => {
  const read = { ...answer, responseId: 'original', timestamp: 100_000 };
  const other = { ...answer, timestamp: 100_000 };
  markResponsesRead(session, [read], 0);
  const saved = getSessionReadPosition(session)!;
  expect(readPositionNeedsOlderMessages([other], saved)).toBe(true);
  const history = [{ ...read, timestamp: 60_000 }, other];
  expect(readPositionNeedsOlderMessages(history, saved)).toBe(false);
  expect(findFirstUnreadResponse(history, saved, true)).toBe(1);
});

test('a jump with no entry receipt can save the visible first unread response', () => {
  const entry = getSessionReadSnapshot(session);
  const visible = { ...answer, responseId: 'first-after-jump' };
  markResponsesRead(session, [visible], 0, entry, {
    hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(session)?.responseId).toBe('first-after-jump');
});

test('a native turn selects the saved occurrence even outside clock drift', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'native-with-drift', timestamp: 50_000 };
  const reply = { ...answer, timestamp: 100_000 };
  markResponsesRead(session, [prompt, reply, { ...reply, timestamp: 101_000 }], 1);
  const position = getSessionReadPosition(session)!;
  const history = [prompt, { ...reply, timestamp: 60_000 }, reply];
  expect(findFirstUnreadResponse(history, position, true)).toBe(2);
});

test('acknowledging an earlier-clock endpoint keeps the visible run’s high water', () => {
  startSessionReadTracking(session, 100);
  const history = [{ ...rows[0], timestamp: 80 }, { ...answer, timestamp: 110 }, { ...question, timestamp: 90 }];
  markResponsesRead(session, history, 2, undefined, {
    hasMore: false, visibleIndices: new Set([1, 2]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(session)).toMatchObject({ throughTime: 90, highWaterTime: 110 });
  expect(findFirstUnreadResponse(history, getSessionReadPosition(session)!, true)).toBe(-1);
});

test('keeps the receipt tab-local when the shared IndexedDB lock is unavailable', () => {
  const sessionId = 'tab-local-receipt';
  vi.stubGlobal('indexedDB', undefined);
  try {
    markResponsesRead(sessionId, [{ ...answer, responseId: 'tab-local-answer' }], 0);
    expect(getSessionReadPosition(sessionId)?.responseId).toBe('tab-local-answer');
    expect(localStorage.getItem(`cloudcli:session-read:v1:${sessionId}`)).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('writes a shared receipt only after the IndexedDB read/write transaction acquires the lock', async () => {
  const sessionId = 'indexed-db-receipt';
  const read = { onsuccess: () => {} };
  const transaction = vi.fn(() => ({ objectStore: () => ({ get: () => read }) }));
  const database = { transaction, onversionchange: () => {}, close: vi.fn() };
  const open = { result: database, onsuccess: () => {} };
  vi.stubGlobal('indexedDB', { open: () => open });
  try {
    markResponsesRead(sessionId, [{ ...answer, responseId: 'transaction-answer' }], 0);
    expect(localStorage.getItem(`cloudcli:session-read:v1:${sessionId}`)).toBeNull();
    open.onsuccess();
    await Promise.resolve();
    await Promise.resolve();
    expect(transaction).toHaveBeenCalledWith('locks', 'readwrite');
    expect(localStorage.getItem(`cloudcli:session-read:v1:${sessionId}`)).toBeNull();
    read.onsuccess();
    expect(JSON.parse(localStorage.getItem(`cloudcli:session-read:v1:${sessionId}`)!).responseId)
      .toBe('transaction-answer');
  } finally {
    database.onversionchange();
    vi.unstubAllGlobals();
  }
});

test('ignores malformed clocks while numbering otherwise identical native replies', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'ordinal-invalid-clock', timestamp: 1_000 };
  const read = { ...answer, timestamp: 1_500 };
  const invalid = { ...read, timestamp: 'invalid' };
  markResponsesRead(session, [prompt, invalid, read], 2);
  expect(getSessionReadPosition(session)?.turnResponseOrdinal).toBe(1);
  expect(findFirstUnreadResponse([prompt, read, { ...read }], getSessionReadPosition(session)!)).toBe(2);
});

test('looks for a native turn beyond the ordinary clock-drift window', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'native-beyond-page', timestamp: 50_000 };
  const reply = { ...answer, timestamp: 100_000 };
  markResponsesRead(session, [prompt, reply], 1);
  const saved = getSessionReadPosition(session)!;
  const unread = { ...question, timestamp: 69_000 };
  expect(readPositionNeedsOlderMessages([unread], saved)).toBe(true);
  const history = [prompt, { ...reply, timestamp: 60_000 }, unread];
  expect(readPositionNeedsOlderMessages(history, saved)).toBe(false);
  expect(findFirstUnreadResponse(history, saved, true)).toBe(2);
});

test('keeps an anonymous replacement unread if the acknowledged stable ID disappeared', () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'replacement-turn', timestamp: 50_000 };
  const reply = { ...answer, timestamp: 100_000 };
  markResponsesRead(session, [prompt, { ...reply, responseId: 'removed-reply' }], 1);
  const history = [prompt, { ...reply, timestamp: 105_000 }];
  expect(findFirstUnreadResponse(history, getSessionReadPosition(session)!, true)).toBe(1);
});

test('retains an unread reply on an older page even when the loaded page begins before the read clock', () => {
  const baseline = { throughTime: 100 };
  const recent = [{ ...rows[0], timestamp: 80 }, { ...answer, timestamp: 120 }];
  expect(readPositionNeedsOlderMessages(recent, baseline)).toBe(true);
  expect(findFirstUnreadResponse([{ ...question, timestamp: 110 }, ...recent], baseline, true)).toBe(0);
});

test('can replace another tab’s earlier baseline when the unsaved receipt is present in history', () => {
  const id = 'unsaved-after-external-baseline';
  const earlier = { ...answer, responseId: 'seen-after-baseline', timestamp: 110 };
  const later = { ...question, responseId: 'seen-next', timestamp: 120 };
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Storage full', 'QuotaExceededError');
  });
  try {
    markResponsesRead(id, [earlier], 0);
  } finally {
    storage.mockRestore();
  }
  const key = `cloudcli:session-read:v1:${id}`;
  localStorage.setItem(key, JSON.stringify({ throughTime: 100 }));
  markResponsesRead(id, [earlier, later], 0, undefined, {
    hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
  });
  expect(JSON.parse(localStorage.getItem(key)!).responseId).toBe('seen-after-baseline');
  markResponsesRead(id, [earlier, later], 1, undefined, {
    hasMore: false, visibleIndices: new Set([1]), isCurrent: () => true,
  });
  expect(JSON.parse(localStorage.getItem(key)!).responseId).toBe('seen-next');
});

test('a missing stable anchor leaves a same-time reply unread until an edit is confirmed', async () => {
  const read = { ...answer, responseId: 'old-at-tie' };
  const replacement = { ...answer, responseId: 'replacement-at-tie' };
  markResponsesRead(session, [read], 0);
  expect(findFirstUnreadResponse([replacement], getSessionReadPosition(session)!, true)).toBe(0);
  markResponsesRead(session, [replacement], 0, undefined, {
    hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(session)?.responseId).toBe('old-at-tie');
  await reconcileSessionReadPositionAfterEdit(session, [replacement], getSessionReadSnapshot(session), () => true);
  markResponsesRead(session, [replacement], 0, undefined, { hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true });
  expect(getSessionReadPosition(session)?.responseId).toBe('replacement-at-tie');
});

test('a same-time replacement in an identified turn stays unread until the verified edit is read', async () => {
  const prompt = { ...rows[0], transcriptAnchorId: 'tied-edit', timestamp: 100 };
  markResponsesRead(session, [prompt, answer], 1);
  const replacement = { ...answer, content: 'Revised' };
  expect(findFirstUnreadResponse([prompt, replacement], getSessionReadPosition(session)!, true)).toBe(1);
  await reconcileSessionReadPositionAfterEdit(session, [prompt, replacement], getSessionReadSnapshot(session), () => true);
  markResponsesRead(session, [prompt, replacement], 1, undefined, {
    hasMore: false, visibleIndices: new Set([1]), isCurrent: () => true,
  });
  expect(findFirstUnreadResponse([prompt, replacement], getSessionReadPosition(session)!, true)).toBe(-1);
});

test('a confirmed history prefix locates a repeated anonymous turn after clock-only changes', () => {
  const prompt = { ...rows[0], timestamp: 100 };
  const history = [prompt, answer, { ...prompt, timestamp: 160 }, { ...answer, timestamp: 170 }];
  markResponsesRead(session, history, 3, undefined, { hasMore: false, isCurrent: () => true });
  const position = getSessionReadPosition(session)!;
  const reloaded = history.map((message) => ({ ...message, timestamp: Number(message.timestamp) + 10 }));
  expect(findFirstUnreadResponse([...reloaded, { ...question, timestamp: 200 }], position, true)).toBe(4);
});

test('keeps a later identical response unread when the earlier anonymous receipt clock drifted', () => {
  const live = { ...answer, content: 'Done', timestamp: 100_000 };
  markResponsesRead(session, [live], 0);
  const history = [
    { ...rows[0], timestamp: 55_000 },
    { ...live, timestamp: 60_000 },
    { ...rows[0], content: 'Check another file', timestamp: 88_000 },
    { ...live, timestamp: 90_000 },
  ];
  expect(findFirstUnreadResponse(history, getSessionReadPosition(session)!, true)).toBe(3);
});

test('changing narration preserves the saved turn in a complete anonymous history', () => {
  const history = [rows[0], rows[1], answer, { ...rows[0], timestamp: 150 }, { ...answer, timestamp: 155 }, question];
  markResponsesRead(session, history, 4, undefined, { hasMore: false, isCurrent: () => true });
  const receipt = getSessionReadPosition(session)!;
  const reloaded = [history[0], { ...history[1], content: 'New progress text' }, ...history.slice(2)];
  expect(findFirstUnreadResponse(reloaded, receipt, true)).toBe(5);
  reloaded[4] = { ...reloaded[4], content: 'A different answer' };
  expect(findFirstUnreadResponse(reloaded, receipt, true)).toBe(4);
});

test('an unresolved anonymous receipt can be on a page beyond an older clock', () => {
  const live = { ...answer, responseId: undefined, timestamp: 100_000 };
  const earlier = { ...rows[0], timestamp: 69_000 };
  const newer = { ...answer, content: 'Later answer', timestamp: 101_000 };
  markResponsesRead(session, [live], 0);
  const position = getSessionReadPosition(session)!;
  expect(readPositionNeedsOlderMessages([earlier, newer], position)).toBe(true);
  expect(findFirstUnreadResponse([{ ...live, timestamp: 90_000 }, { ...question, timestamp: 95_000 }, earlier, newer], position, true)).toBe(1);
});

test('a verified edit allows reading its replacement below the earlier high-water clock', async () => {
  const first = { ...answer, responseId: 'earlier-clock-ahead', timestamp: 400 };
  const old = { ...answer, responseId: 'deleted-answer', timestamp: 380 };
  const replacement = { ...answer, responseId: 'replacement-answer', timestamp: 390 };
  markResponsesRead(session, [first], 0);
  markResponsesRead(session, [first, old], 1);
  const position = getSessionReadPosition(session)!;
  expect(position).toMatchObject({ throughTime: 380, highWaterTime: 400 });
  const history = [{ ...first, timestamp: 350 }, replacement];
  expect(findFirstUnreadResponse(history, position)).toBe(-1);
  expect(findFirstUnreadResponse(history, position, true)).toBe(1);
  await reconcileSessionReadPositionAfterEdit(session, history, getSessionReadSnapshot(session), () => true, history.slice(0, 1));
  markResponsesRead(session, history, 1, undefined, {
    visibleIndices: new Set([1]), hasMore: false, isCurrent: () => true,
  });
  expect(getSessionReadPosition(session)?.responseId).toBe('replacement-answer');
});

test('keeps a rewritten answer at the same time after an anonymous prompt unread', () => {
  const prompt = { ...rows[0], timestamp: 100 };
  const original = { ...answer, timestamp: 140 };
  markResponsesRead(session, [prompt, original], 1, undefined, { hasMore: false, isCurrent: () => true });
  const position = getSessionReadPosition(session)!;
  const replacement = { ...original, content: 'Rewritten answer at the same timestamp' };
  expect(findFirstUnreadResponse([prompt, original], position, true)).toBe(-1);
  expect(findFirstUnreadResponse([prompt, replacement], position, true)).toBe(1);
});

test('keeps paging when a partial page contains an anonymous lookalike with an old clock', () => {
  const live = { ...answer, timestamp: 100_000 };
  markResponsesRead(session, [live], 0);
  const position = getSessionReadPosition(session)!;
  const partial = [{ ...rows[0], timestamp: 69_000 }, { ...live, timestamp: 99_000 }];
  expect(readPositionNeedsOlderMessages(partial, position)).toBe(true);
  expect(findFirstUnreadResponse([{ ...live, timestamp: 90_000 }, { ...question, timestamp: 95_000 }, ...partial], position, true)).toBe(1);
});

function failSharedReceiptWrite() {
  const setItem = Storage.prototype.setItem;
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith('cloudcli:session-read:')) throw new Error('write unavailable');
    setItem.call(this, key, value);
  });
}

test('preserves an earlier unattended baseline when another tab saves a later one', () => {
  const isolatedSession = 'earlier-unattended-baseline';
  const write = failSharedReceiptWrite();
  startSessionReadTracking(isolatedSession, 100);
  write.mockRestore();
  localStorage.setItem(`cloudcli:session-read:v1:${isolatedSession}`, JSON.stringify({ throughTime: 200 }));
  const position = getSessionReadPosition(isolatedSession)!;
  expect(position.throughTime).toBe(100);
  expect(findFirstUnreadResponse([{ ...answer, timestamp: 150 }], position)).toBe(0);
});

test('reading after an edit cannot advance across a hidden response', async () => {
  const repairSession = 'viewport-repair-below-clock';
  const deleted = { ...answer, responseId: 'deleted', timestamp: 100 };
  const history = [
    { ...answer, responseId: 'first-replacement', timestamp: 105 },
    { ...question, responseId: 'qualifies-as-read', timestamp: 95 },
    { ...answer, responseId: 'next-visible', timestamp: 110 },
  ];
  markResponsesRead(repairSession, [deleted], 0);
  expect(getSessionReadPosition(repairSession)?.responseId).toBe('deleted');
  expect(findFirstUnreadResponse(history, getSessionReadPosition(repairSession)!, true)).toBe(0);
  await reconcileSessionReadPositionAfterEdit(repairSession, history, getSessionReadSnapshot(repairSession), () => true);
  markResponsesRead(repairSession, history, 2, undefined, {
    visibleIndices: new Set([0, 2]), hasMore: false, isCurrent: () => true,
  });
  const repaired = getSessionReadPosition(repairSession)!;
  expect(repaired.responseId).toBe('first-replacement');
  expect(findFirstUnreadResponse(history, repaired, true)).toBe(1);
});

test.each([false, true])('acknowledges the earlier-clock question only when its endpoint is visible: %s', (visible) => {
  const id = 'out-of-order-time-only-baseline';
  const history = [
    { ...answer, responseId: 'first', timestamp: 110 },
    { ...question, responseId: 'earlier-clock', timestamp: 90 },
    { ...answer, responseId: 'last', timestamp: 120 },
  ];
  startSessionReadTracking(id, 100);

  markResponsesRead(id, history, visible ? 1 : 2, undefined, {
    visibleIndices: new Set(visible ? [0, 1] : [0, 2]), hasMore: false, isCurrent: () => true,
  });

  const read = getSessionReadPosition(id)!;
  expect(read.responseId).toBe(visible ? 'earlier-clock' : 'first');
  expect(findFirstUnreadResponse(history, read, true)).toBe(visible ? 2 : 1);
});

test('does not add high water from a failed unattended baseline', () => {
  const sessionId = 'unattended-baseline-no-high-water';
  const write = failSharedReceiptWrite();
  startSessionReadTracking(sessionId, 200);
  write.mockRestore();
  localStorage.setItem(`cloudcli:session-read:v1:${sessionId}`, JSON.stringify({ throughTime: 100 }));
  expect(getSessionReadPosition(sessionId)).toEqual({ throughTime: 100 });
});

test('uses the earlier unattended baseline when another tab writes while the transaction waits', () => {
  const sessionId = 'pending-unattended-baseline';
  const { queue } = queueReceiptTransactions();
  const key = `cloudcli:session-read:v1:${sessionId}`;
  try {
    const setItem = Storage.prototype.setItem;
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name, value) {
      if (this === sessionStorage) throw new Error('tab storage unavailable');
      setItem.call(this, name, value);
    });
    try {
      startSessionReadTracking(sessionId, 100);
    } finally {
      write.mockRestore();
    }
    localStorage.setItem(key, JSON.stringify({ throughTime: 200 }));
    expect(findFirstUnreadResponse([{ ...answer, timestamp: 150 }], getSessionReadPosition(sessionId)!)).toBe(0);
    queue[0]();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ throughTime: 100 });
  } finally {
    vi.unstubAllGlobals();
  }
});

test('ignores an endpoint index past the loaded response list', () => {
  const sessionId = 'viewport-past-count';
  const reply = { ...answer, responseId: 'visible-answer' };
  markResponsesRead(sessionId, [reply], 1, undefined, {
    hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
  });
  expect(getSessionReadPosition(sessionId)?.responseId).toBe('visible-answer');
});

test('reconciliation waits for the receipt lock and preserves a concurrent tab update', async () => {
  const sessionId = 'newer-concurrent-edit-receipt';
  const before = { ...answer, responseId: 'before-external-write', timestamp: 100 };
  const later = { ...answer, responseId: 'later-external-write', timestamp: 120 };
  markResponsesRead(sessionId, [before], 0);
  const snapshot = getSessionReadSnapshot(sessionId);
  markResponsesRead(sessionId, [before, later], 1);
  const { queue } = queueReceiptTransactions();
  try {
    let finished = false;
    const reconciliation = reconcileSessionReadPositionAfterEdit(sessionId, [question], snapshot, () => true);
    void reconciliation.then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    queue[0]();
    await reconciliation;
    expect(getSessionReadPosition(sessionId)?.responseId).toBe(later.responseId);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a stale complete page cannot replace a newer shared anchor at the same time', () => {
  const earlier = { ...answer, responseId: 'stale-earlier', timestamp: 110 };
  const later = { ...question, responseId: 'other-tab-later', timestamp: 110 };
  const key = `cloudcli:session-read:v1:${session}`;
  const otherTabReceipt = JSON.stringify({ responseId: later.responseId, throughTime: later.timestamp });
  localStorage.setItem(key, otherTabReceipt);
  markResponsesRead(session, [earlier], 0, undefined, {
    hasMore: false, visibleIndices: new Set([0]), isCurrent: () => true,
  });
  expect(localStorage.getItem(key)).toBe(otherTabReceipt);
});
