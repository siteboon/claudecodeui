import assert from 'node:assert/strict';

import { test } from 'vitest';

import type { SessionWithProvider } from '@/shared/types';
import { buildProjectSessionTree } from '@/modules/sidebar/utils/projectSessionTree';

const session = (id: string, parent: string | null = null, overrides: Partial<SessionWithProvider> = {}): SessionWithProvider => ({
  id, summary: id, __provider: 'claude', forkedFromSessionId: parent, ...overrides,
});
const shape = (sessions: SessionWithProvider[]) => buildProjectSessionTree(sessions, 'project').map((row) => (
  [row.session.id, row.parentId, row.depth, row.hasChildren]
));

test('a family follows its newest descendant, with parents first and siblings in recency order', () => {
  assert.deepEqual(shape([
    session('grandchild', 'older-child'), session('unrelated'), session('newer-child', 'root'),
    session('older-child', 'root'), session('root'),
  ]), [
    ['root', null, 0, true], ['older-child', 'root', 1, true], ['grandchild', 'older-child', 2, false],
    ['newer-child', 'root', 1, false], ['unrelated', null, 0, false],
  ]);
});

test('off-page ancestors provide context without duplicating loaded rows or replacing their current titles', () => {
  const child = session('child', 'parent', { forkAncestors: [session('parent', 'root'), session('root')] });
  const rows = buildProjectSessionTree([child, session('parent', 'root', { summary: 'Renamed parent' })], 'project');
  assert.deepEqual(rows.map((row) => row.session.id), ['root', 'parent', 'child']);
  assert.equal(rows[1].session.summary, 'Renamed parent');
  assert.equal(rows[0].session.__projectId, 'project');
  assert.deepEqual(child.forkAncestors?.map((ancestor) => ancestor.summary), ['parent', 'root']);
});

test('missing parents, self links and cross-provider cycles never hide or duplicate a session', () => {
  const rows = buildProjectSessionTree([
    session('orphan', 'missing', { forkAncestors: [session('disconnected')] }),
    session('self', 'self'), session('a', 'b'), session('b', 'a'),
    session('codex', 'a', { __provider: 'codex' }),
  ], 'project');
  assert.deepEqual(rows.map((row) => row.session.id).sort(), ['a', 'b', 'codex', 'orphan', 'self']);
  assert.equal(rows.find((row) => row.session.id === 'orphan')?.depth, 0);
  assert.equal(rows.find((row) => row.session.id === 'self')?.depth, 0);
  assert.equal(rows.find((row) => row.session.id === 'codex')?.parentId, 'a');
});

test('cross-agent ancestry connects loaded and off-page parents while preserving each agents identity', () => {
  const rows = buildProjectSessionTree([
    session('execution', 'planning', { __provider: 'codex', __projectId: 'project', forkAncestors: [session('planning', 'root'), session('root', null, { __provider: 'opencode' })] }),
    session('planning', 'root', { __projectId: 'project' }),
  ], 'project');
  assert.deepEqual(rows.map(({ session: entry, parentId, depth }) => [entry.id, entry.__provider, parentId, depth]), [
    ['root', 'opencode', null, 0], ['planning', 'claude', 'root', 1], ['execution', 'codex', 'planning', 2],
  ]);
});

test('a loaded parent from another project cannot claim a cross-agent child', () => {
  const rows = buildProjectSessionTree([
    session('child', 'foreign', { __provider: 'codex', __projectId: 'project' }),
    session('foreign', null, { __projectId: 'other-project' }),
  ], 'project');
  assert.equal(rows.find((row) => row.session.id === 'child')?.parentId, null);
});

test('unrelated sessions preserve flat order and object identities', () => {
  const input = [session('first'), session('second')];
  const rows = buildProjectSessionTree(input, 'project');
  assert.deepEqual(rows.map((row) => row.session), input);
  assert.equal(rows[0].session, input[0]);
  assert.ok(rows.every((row) => row.depth === 0 && !row.hasChildren));
});

test('the last sibling follows displayed family order rather than the raw page order', () => {
  const rows = buildProjectSessionTree([
    session('grandchild', 'older-child'), session('unrelated'), session('newer-child', 'root'),
    session('older-child', 'root'), session('root'),
  ], 'project');
  assert.deepEqual(rows.map(({ session: row, isLastSibling }) => [row.id, isLastSibling]), [
    ['root', false], ['older-child', false], ['grandchild', true], ['newer-child', true], ['unrelated', true],
  ]);
});

test('deep fork chains are projected without recursive stack overflow', () => {
  const input = Array.from({ length: 5000 }, (_, index) => session(`s${index}`, index ? `s${index - 1}` : null)).reverse();
  const rows = buildProjectSessionTree(input, 'project');
  assert.equal(rows.length, input.length);
  assert.equal(rows[0].session.id, 's0');
  assert.equal(rows.at(-1)?.depth, 4999);
});


test('newest fork snapshot wins when siblings carry stale off-page ancestor metadata', () => {
  const rows = buildProjectSessionTree([
    session('new-fork', 'parent', { forkAncestors: [session('parent', null, { summary: 'Renamed parent', lastActivity: '2026-11-01' })] }),
    session('old-fork', 'parent', { forkAncestors: [session('parent', null, { summary: 'Old title', lastActivity: '2026-10-01' })] }),
  ], 'project');
  assert.equal(rows[0].session.id, 'parent');
  assert.equal(rows[0].session.summary, 'Renamed parent');
  assert.equal(rows[0].session.lastActivity, '2026-11-01');
});

test('pins lift complete families and unpinning restores recency without changing ancestry', () => {
  const input = [session('newest'), session('child', 'pinned-root'), session('pinned-child', 'root'),
    session('pinned-root'), session('root')];
  const pinned = buildProjectSessionTree(input, 'project', ['pinned-child', 'pinned-root']);
  assert.deepEqual(pinned.map((row) => [row.session.id, row.parentId, row.depth]), [
    ['root', null, 0], ['pinned-child', 'root', 1], ['pinned-root', null, 0], ['child', 'pinned-root', 1], ['newest', null, 0],
  ]);
  assert.deepEqual(shape(input), [
    ['newest', null, 0, false], ['pinned-root', null, 0, true], ['child', 'pinned-root', 1, false],
    ['root', null, 0, true], ['pinned-child', 'root', 1, false],
  ]);
});

test('a nested pin lifts its whole family, preserving sibling recency and the newest pin across multiple families', () => {
  const input = [session('unrelated'), session('sibling', 'root'), session('other-child', 'other-root'),
    session('leaf', 'child'), session('child', 'root'), session('root'), session('other-root')];
  const ids = (pins: string[]) => buildProjectSessionTree(input, 'project', pins).map((row) => row.session.id);
  assert.deepEqual(ids(['leaf', 'other-child', 'child']), ['root', 'sibling', 'child', 'leaf', 'other-root', 'other-child', 'unrelated']);
  assert.deepEqual(ids(['other-child', 'child']), ['other-root', 'other-child', 'root', 'sibling', 'child', 'leaf', 'unrelated']);
  assert.deepEqual(ids(['child']), ['root', 'sibling', 'child', 'leaf', 'unrelated', 'other-root', 'other-child']);
  assert.deepEqual(ids([]), ['unrelated', 'root', 'sibling', 'child', 'leaf', 'other-root', 'other-child']);
  assert.equal(new Set(ids(['root', 'child', 'leaf'])).size, input.length);
});

test('pins on off-page ancestor context lift the complete family', () => {
  const child = session('child', 'parent', { forkAncestors: [session('parent', 'root'), session('root')] });
  const rows = buildProjectSessionTree([session('unrelated'), child], 'project', ['parent']);
  assert.deepEqual(rows.map((row) => [row.session.id, row.parentId, row.depth]), [
    ['root', null, 0], ['parent', 'root', 1], ['child', 'parent', 2], ['unrelated', null, 0],
  ]);
});
