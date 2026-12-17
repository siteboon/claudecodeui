import assert from 'node:assert/strict';

import { afterEach, test, vi } from 'vitest';

import {
  appendQuoteToDraft,
  buildQuoteBlock,
  parseQuoteSourceHref,
  isQuoteAttribution,
  setPendingQuoteJump,
  takePendingQuoteJump,
} from '@/modules/chat/utils/quoteReply';

/**
 * A quote is ordinary markdown in the message, so these pin the exact text the
 * composer receives: it is what the agent reads, what the sent bubble renders
 * as a blockquote, and — for a quote taken to a new session — the only place
 * the session it came from is recorded.
 */

afterEach(() => {
  vi.useRealTimers();
  // Leaves no request behind for the next test to take.
  takePendingQuoteJump('session-a');
});

test('every selected line is quoted', () => {
  assert.equal(buildQuoteBlock('first line\nsecond line'), '> first line\n> second line');
});

test('a selection across paragraphs keeps one blank quoted line between them', () => {
  assert.equal(
    buildQuoteBlock('  first paragraph\r\n\r\n\r\nsecond paragraph  \n'),
    '> first paragraph\n>\n> second paragraph',
  );
});

test('a quote taken to a new session ends with a link to its source session', () => {
  assert.equal(
    buildQuoteBlock('the cable is too short', { sessionId: 'abc-123', title: 'Power strips' }),
    '> the cable is too short\n>\n> — [Power strips](/session/abc-123)',
  );
});

test('a session title cannot break out of the attribution link', () => {
  const block = buildQuoteBlock('quoted', { sessionId: 'abc', title: 'Fix [draft]\nparser \\ lexer' });
  assert.equal(block.split('\n').at(-1), '> — [Fix \\[draft\\] parser \\\\ lexer](/session/abc)');
});

test('a long session title is elided in the attribution', () => {
  const block = buildQuoteBlock('quoted', { sessionId: 'abc', title: 'x'.repeat(200) });
  const linkText = block.split('\n').at(-1)?.match(/\[(.*)\]/)?.[1] ?? '';
  assert.equal(linkText.length, 60);
  assert.ok(linkText.endsWith('…'));
});

test('the attribution href round-trips a session id that needs encoding', () => {
  const block = buildQuoteBlock('quoted', { sessionId: 'ses/01 a', title: 'Title' });
  const href = block.match(/\]\((.*)\)$/)?.[1];
  assert.equal(href, '/session/ses%2F01%20a');
  assert.equal(parseQuoteSourceHref(href), 'ses/01 a');
});

test('only a session route is read as a quote source', () => {
  assert.equal(parseQuoteSourceHref('/session/abc-123'), 'abc-123');
  assert.equal(parseQuoteSourceHref('/session/abc/extra'), null);
  assert.equal(parseQuoteSourceHref('src/session/abc.ts'), null);
  assert.equal(parseQuoteSourceHref('https://example.com/session/abc'), null);
  assert.equal(parseQuoteSourceHref('/session/%E0%A4'), null);
  assert.equal(parseQuoteSourceHref(undefined), null);
});

test('a quote in an empty composer leaves a free line under it', () => {
  assert.equal(appendQuoteToDraft('', '> quoted'), '> quoted\n\n');
});

test('a quote goes after what is already typed, so quotes stay in order', () => {
  assert.equal(
    appendQuoteToDraft('> first\n\nmy answer  \n', '> second'),
    '> first\n\nmy answer\n\n> second\n\n',
  );
});

test('a selected line that starts with a quote mark stays text inside the one quote', () => {
  // Unescaped, `> > npm install` is a quote inside the quote, and the
  // attribution under it would belong to the outer one only.
  assert.equal(
    buildQuoteBlock('Run this:\n> npm install\n  > indented prompt'),
    '> Run this:\n> \\> npm install\n>   \\> indented prompt',
  );
  assert.equal(buildQuoteBlock('a > b'), '> a > b', 'a mark inside a line is already text');
});

test('only the mark and the session link make an attribution line', () => {
  assert.equal(isQuoteAttribution('— Earlier work', 'Earlier work'), true);
  assert.equal(isQuoteAttribution('  —  Earlier   work \n', 'Earlier work'), true);
  assert.equal(isQuoteAttribution('see Earlier work for details', 'Earlier work'), false);
  assert.equal(isQuoteAttribution('Earlier work', 'Earlier work'), false);
});

const QUOTED_AT = '2024-01-01T10:01:00.000Z';

test('a pending jump is handed to the session it was requested for, once', () => {
  setPendingQuoteJump('session-a', { quote: 'the quoted text', quotedAt: QUOTED_AT });
  assert.equal(takePendingQuoteJump('session-b'), null);
  // The time of the quoting turn travels with it: without it the session
  // that opens could not tell the reply that was quoted from a later repeat.
  assert.deepEqual(takePendingQuoteJump('session-a'), { quote: 'the quoted text', quotedAt: QUOTED_AT });
  assert.equal(takePendingQuoteJump('session-a'), null);
});

test('a pending jump that was never collected expires', () => {
  vi.useFakeTimers();
  setPendingQuoteJump('session-a', { quote: 'the quoted text', quotedAt: QUOTED_AT });
  vi.advanceTimersByTime(61_000);
  assert.equal(takePendingQuoteJump('session-a'), null);
});
