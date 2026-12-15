import assert from 'node:assert/strict';
import test from 'node:test';

import { filterSessionMessages, summarizeToolMessage } from '@/modules/agent/agent-messages.service.js';

test('tool summaries read inputs that were stored as JSON strings', () => {
  assert.equal(
    summarizeToolMessage({ toolName: 'exec_command', toolInput: JSON.stringify({ cmd: 'npm test' }), toolResult: { content: 'ok' } }),
    '[command npm test (ok)]',
  );
  assert.equal(
    summarizeToolMessage({ toolName: 'Edit', toolInput: '{"file_path":"src/a.ts"}', toolResult: { content: 'ok' } }),
    '[edited src/a.ts]',
  );
  assert.equal(summarizeToolMessage({ toolName: 'Grep', toolInput: 'not json' }), '[tool Grep]');
});

test('tool summaries report running, failed and cancelled commands', () => {
  const command = { toolName: 'Bash', toolInput: { command: 'sleep 5' } };
  assert.equal(summarizeToolMessage(command), '[command sleep 5 (running)]');
  assert.equal(summarizeToolMessage({ ...command, status: 'completed' }), '[command sleep 5 (ok)]');
  assert.equal(summarizeToolMessage({ ...command, toolResult: { isError: true } }), '[command sleep 5 (failed)]');
  assert.equal(summarizeToolMessage({ ...command, status: 'cancelled' }), '[command sleep 5 (cancelled)]');
  assert.equal(summarizeToolMessage({ toolName: '  ' }), null);
});

test('tool summaries read OpenCode filePath inputs and mark unfinished edits', () => {
  const edit = { toolName: 'edit', toolInput: { filePath: '/tmp/x.ts' } };
  assert.equal(summarizeToolMessage(edit), '[edited /tmp/x.ts (running)]');
  assert.equal(summarizeToolMessage({ ...edit, toolResult: { content: 'ok' } }), '[edited /tmp/x.ts]');
  assert.equal(summarizeToolMessage({ ...edit, toolResult: { isError: true } }), '[edited /tmp/x.ts (failed)]');
  assert.equal(summarizeToolMessage({ ...edit, status: 'cancelled' }), '[edited /tmp/x.ts (cancelled)]');
  assert.equal(summarizeToolMessage({ toolName: 'write', toolInput: {} }), '[edited file (running)]');
  assert.equal(
    summarizeToolMessage({ toolName: 'read', toolInput: { filePath: '/tmp/x.ts' }, toolResult: { content: 'x' } }),
    '[tool read /tmp/x.ts]',
  );
});

test('session messages keep user and assistant text and drop everything else', () => {
  const rows = [
    { id: 'u1', kind: 'text', role: 'user', content: ' hello ', timestamp: '2026-01-01T00:00:00Z' },
    { id: 'a1', kind: 'thinking', role: 'assistant', content: 'secret reasoning' },
    { id: 'c1', kind: 'text', role: 'user', content: '/clear', contextCleared: true },
    { id: 'o1', kind: 'text', role: 'user', content: 'stdout', isLocalCommandStdout: true },
    { id: 'e1', kind: 'text', role: 'assistant', content: '   ' },
    { id: 't1', kind: 'tool_use', toolName: 'Bash', toolInput: { command: 'ls' }, toolResult: { content: 'a\nb' } },
    { id: 'a2', kind: 'text', role: 'assistant', content: 'done' },
    null,
  ];

  assert.deepEqual(filterSessionMessages(rows, false), [
    { id: 'u1', role: 'user', kind: 'text', timestamp: '2026-01-01T00:00:00Z', text: 'hello' },
    { id: 'a2', role: 'assistant', kind: 'text', timestamp: null, text: 'done' },
  ]);
  assert.deepEqual(
    filterSessionMessages(rows, true).map((row) => [row.id, row.kind, row.text]),
    [['u1', 'text', 'hello'], ['t1', 'tool_summary', '[command ls (ok)]'], ['a2', 'text', 'done']],
  );
});
