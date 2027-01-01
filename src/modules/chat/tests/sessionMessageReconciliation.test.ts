import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';
import { removeOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';

const createUserMessage = (
  id: string,
  timestamp: string,
  overrides: Partial<NormalizedMessage> = {},
): NormalizedMessage => ({
  id,
  sessionId: 'session-1',
  timestamp,
  provider: 'claude',
  kind: 'text',
  role: 'user',
  content: '',
  ...overrides,
});

test('replaces an optimistic image-only turn with its persisted Claude copy', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png', name: 'image.png' }],
  });
  const persisted = createUserMessage('claude_image', '2026-07-28T20:30:26.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('does not collapse an attachment-only turn into a server row without attachments', () => {
  const local = createUserMessage('local_image', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/upload.png' }],
  });
  const persisted = createUserMessage('claude_empty', '2026-07-28T20:30:22.000Z');

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), [local]);
});

test('matches optimistic attachment turns to persisted turns one-to-one', () => {
  const firstLocal = createUserMessage('local_first', '2026-07-28T20:30:21.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/first.png' }],
  });
  const secondLocal = createUserMessage('local_second', '2026-07-28T20:30:25.000Z', {
    images: [{ path: 'C:/Users/test/.cloudcli/assets/second.png' }],
  });
  const firstPersisted = createUserMessage('claude_first', '2026-07-28T20:30:22.000Z', {
    images: [{ data: 'data:image/png;base64,AAAA' }],
  });

  const remainingRealtime = removeOptimisticUserEchoes(
    [firstPersisted],
    [firstLocal, secondLocal],
  );

  assert.deepEqual(remainingRealtime.map((message) => message.id), ['local_second']);
});

test('keeps the existing optimistic text reconciliation behavior', () => {
  const local = createUserMessage('local_text', '2026-07-28T20:30:21.000Z', {
    content: 'hello',
  });
  const persisted = createUserMessage('claude_text', '2026-07-28T20:30:26.000Z', {
    content: 'hello',
  });

  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);
});

test('a replacement echo survives a kept turn that repeats its text', () => {
  // The exact shape a rewind that branches produces: the turn that survived
  // the cut is re-stamped to the moment of the copy, one second before the
  // replacement was typed, and happens to say the same thing the user just
  // corrected their message to.
  const userRow = (id: string, content: string, timestamp: string) => ({
    id,
    kind: 'text',
    role: 'user',
    provider: 'codex',
    sessionId: 's1',
    content,
    timestamp,
  }) as NormalizedMessage;

  const kept = [userRow('kept', 'continue', '2026-01-01T00:00:21.000Z')];
  const echo = {
    ...userRow('local_1', 'continue', '2026-01-01T00:00:20.000Z'),
    replacesAnchorId: 'turn-b',
    replacesAfterRowCount: kept.length,
  } as NormalizedMessage;

  assert.deepEqual(removeOptimisticUserEchoes(kept, [echo]), [echo]);

  // Once the provider has written the replacement, it is a row the cut did not
  // keep, so it retires the echo.
  const persisted = [...kept, userRow('persisted', 'continue', '2026-01-01T00:00:25.000Z')];
  assert.deepEqual(removeOptimisticUserEchoes(persisted, [echo]), []);
});

test('a large image saved as a file retires the bubble that showed it as an image', () => {
  const attachment = { path: '/stored/photo.png', name: 'photo.png' };
  const local = createUserMessage('local_photo', '2026-07-28T20:30:21.000Z', {
    content: 'describe', images: [attachment],
  });
  const persisted = createUserMessage('claude_photo', '2026-07-28T20:30:22.000Z', {
    content: 'describe', files: [attachment],
  });
  assert.deepEqual(removeOptimisticUserEchoes([persisted], [local]), []);

  // Another file, or a second identical send, is not that bubble's message.
  const other = { ...persisted, files: [{ path: '/stored/other.png', name: 'other.png' }] };
  assert.equal(removeOptimisticUserEchoes([other], [local]).length, 1);
  assert.equal(removeOptimisticUserEchoes([persisted], [local, { ...local, id: 'local_again' }]).length, 1);
  // Nor is a file sent right after it with the same words.
  const file = createUserMessage('local_file', '2026-07-28T20:30:20.000Z', {
    content: 'describe', files: [{ path: '/stored/notes.txt', name: 'notes.txt' }],
  });
  assert.equal(removeOptimisticUserEchoes([persisted], [file]).length, 1);
});

test('replaces a prompt the provider stored as a command of its own', () => {
  // Antigravity keeps a prompt sent in plan mode as `/plan <prompt>`.
  const persisted = createUserMessage('agy_plan', '2026-07-28T20:30:22.000Z', {
    provider: 'antigravity',
    content: '/plan Add a login page',
    commandName: '/plan',
    commandArgs: 'Add a login page',
  });
  const sentAt = '2026-07-28T20:30:21.000Z';

  const sentInPlanMode = createUserMessage('local_mode', sentAt, { provider: 'antigravity', content: 'Add a login page' });
  assert.deepEqual(removeOptimisticUserEchoes([persisted], [sentInPlanMode]), []);

  const typedByHand = createUserMessage('local_typed', sentAt, { content: '/plan Add a login page' });
  assert.deepEqual(removeOptimisticUserEchoes([persisted], [typedByHand]), []);

  const otherPrompt = createUserMessage('local_other', sentAt, { content: 'Add a logout page' });
  assert.deepEqual(removeOptimisticUserEchoes([persisted], [otherPrompt]), [otherPrompt]);
});

test('keeps a prompt that only repeats the argument of a command the CLI ran itself', () => {
  // Claude Code answers `/model haiku` itself; a prompt "haiku" sent next is a turn of its own.
  const ranByTheCli = createUserMessage('claude_command', '2026-07-28T20:30:19.000Z', {
    content: '/model haiku',
    commandName: '/model',
    commandArgs: 'haiku',
    isLocalCommand: true,
  });
  const prompt = createUserMessage('local_prompt', '2026-07-28T20:30:21.000Z', { content: 'haiku' });

  assert.deepEqual(removeOptimisticUserEchoes([ranByTheCli], [prompt]), [prompt]);
});

test('a new prompt survives a recent command with the same arguments outside Antigravity plan mode', () => {
  for (const provider of ['claude', 'antigravity'] as const) {
    const command = createUserMessage('saved', '2026-07-28T20:30:20.000Z', {
      provider, content: '/model haiku', commandName: '/model', commandArgs: 'haiku',
    });
    const prompt = createUserMessage('local_2', '2026-07-28T20:30:22.000Z', { provider, content: 'haiku' });
    assert.deepEqual(removeOptimisticUserEchoes([command], [prompt]), [prompt]);
  }
});
