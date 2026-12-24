import assert from 'node:assert/strict';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';

const provider = new ClaudeSessionsProvider();
const SCALE_NOTE =
  '[Image: original 1200x3000, displayed at 1030x2576. Multiply coordinates by 1.17 to map to original image.]';
const SOURCE_NOTE = '[Image: source: /tmp/images/1.png]';

// Shaped like the live stream: no `isMeta`, which only the transcript carries.
const normalize = (content: unknown) => provider.normalizeMessage({
  type: 'user',
  uuid: 'u-1',
  timestamp: '2026-01-01T00:00:00.000Z',
  message: { role: 'user', content },
}, 'claude-image-notes-1');

test('an injected image note is not shown as a user message', () => {
  for (const note of [SCALE_NOTE, SOURCE_NOTE, `${SOURCE_NOTE}\n${SCALE_NOTE}`]) {
    assert.deepEqual(normalize(note), []);
    assert.deepEqual(normalize([{ type: 'text', text: note }]), []);
  }
});

test('a prompt that quotes an image note is kept whole', () => {
  for (const text of [`${SCALE_NOTE} why do I see this?`, `what is ${SOURCE_NOTE}`, '[Image: my cat]']) {
    assert.equal(normalize(text)[0]?.content, text);
  }
});

test('an attached image survives when its only text is a note', () => {
  const [row, ...rest] = normalize([
    { type: 'text', text: SOURCE_NOTE },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]);
  assert.equal(rest.length, 0);
  assert.equal(row.content, '');
  assert.deepEqual(row.images, [{ data: 'data:image/png;base64,AAAA' }]);
});
