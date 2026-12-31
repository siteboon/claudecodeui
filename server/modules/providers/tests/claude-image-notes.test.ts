import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const provider = new ClaudeSessionsProvider();
const SCALE_NOTE =
  '[Image: original 1200x3000, displayed at 1030x2576. Multiply coordinates by 1.17 to map to original image.]';
const SOURCE_NOTE = '[Image: source: /tmp/images/1.png]';
const FILES_INPUT = '<files_input>\n1. /tmp/files/notes.txt\n</files_input>';
const IMAGE_BLOCK = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };

const normalize = (content: unknown, flags: Record<string, unknown> = {}) => provider.normalizeMessage({
  type: 'user',
  uuid: 'u-1',
  timestamp: '2026-01-01T00:00:00.000Z',
  message: { role: 'user', content },
  ...flags,
}, 'claude-image-notes-1');

// Shaped like the live stream: `isSynthetic`, but no `isMeta`.
const normalizeInjected = (content: unknown) => normalize(content, { isSynthetic: true });

test('an injected image note is not shown as a user message', () => {
  for (const note of [SCALE_NOTE, SOURCE_NOTE, `${SOURCE_NOTE}\n${SCALE_NOTE}`]) {
    assert.deepEqual(normalizeInjected(note), []);
    assert.deepEqual(normalizeInjected([{ type: 'text', text: note }]), []);
  }
});

test('other synthetic text is not mistaken for an image note', () => {
  for (const text of [`${SCALE_NOTE} why do I see this?`, '[Image: my cat]']) {
    assert.equal(normalizeInjected(text)[0]?.content, text);
  }
});

test('a note the user sent is kept', () => {
  assert.equal(normalize(SCALE_NOTE)[0]?.content, SCALE_NOTE);
  assert.equal(normalize([{ type: 'text', text: SCALE_NOTE }])[0]?.content, SCALE_NOTE);
});

test('a note the user sent keeps its attached files and images', () => {
  const text = `${SOURCE_NOTE}\n\n${FILES_INPUT}`;

  const [fromString] = normalize(text);
  assert.equal(fromString.content, SOURCE_NOTE);
  assert.equal((fromString.files as unknown[]).length, 1);

  const [fromBlocks, ...rest] = normalize([{ type: 'text', text }, IMAGE_BLOCK]);
  assert.equal(rest.length, 0);
  assert.equal(fromBlocks.content, SOURCE_NOTE);
  assert.equal((fromBlocks.files as unknown[]).length, 1);
  assert.equal((fromBlocks.images as unknown[]).length, 1);
});
