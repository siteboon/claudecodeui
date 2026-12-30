import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import type { GitFileDiffResponse, GitStatusResponse, Project } from '@/shared/types';

/**
 * When the Changes tab asks for diffs. Status lists every file of a new folder,
 * so a diff request per listed file would flood the server; only rows the user
 * opened may cost a request.
 */

const diffCalls: { projectId: string; filePath: string }[] = [];
let statusResponse: GitStatusResponse = {};
// Bumped by tests to tell a reloaded diff from the one loaded first.
let diffVersion = 1;
// While true, diff requests stay pending until a test answers them, in any order.
let holdDiffs = false;
const heldDiffs: ((payload: GitFileDiffResponse) => void)[] = [];

// What the server answers to a discard or a delete.
let removalResponse: { success?: boolean; error?: string } | Promise<{ error: string }> = {};

vi.mock('@/shared/hooks/useSelectedProvider', () => ({ useSelectedProvider: () => 'claude' }));

vi.mock('@/shared/api', () => ({
  api: {
    git: {
      status: async () => ({ json: async () => statusResponse }),
      branches: async () => ({ json: async () => ({ branches: ['main'] }) }),
      remoteStatus: async () => ({ json: async () => ({ hasRemote: false }) }),
      discard: async () => ({ json: async () => removalResponse }),
      deleteUntracked: async () => ({ json: async () => removalResponse }),
      diff: async (projectId: string, filePath: string) => {
        diffCalls.push({ projectId, filePath });
        if (holdDiffs) {
          const payload = await new Promise<GitFileDiffResponse>((resolve) => { heldDiffs.push(resolve); });
          return { json: async () => payload };
        }
        return { json: async () => ({ diff: `+${filePath} v${diffVersion}` }) };
      },
    },
  },
}));

const project = (projectId: string) => ({ projectId, fullPath: `/workspace/${projectId}` }) as Project;

const renderController = async (selectedProject: Project) => {
  const rendered = renderHook(
    (props: { selectedProject: Project }) =>
      useGitPanelController({ selectedProject: props.selectedProject, activeView: 'changes' }),
    { initialProps: { selectedProject } },
  );
  await waitFor(() => assert.ok(rendered.result.current.gitStatus));
  return rendered;
};

beforeEach(() => {
  diffCalls.length = 0;
  diffVersion = 1;
  holdDiffs = false;
  heldDiffs.length = 0;
  statusResponse = { branch: 'main', hasCommits: true, untracked: ['scripts/a.mjs', 'scripts/b.mjs'] };
});

test('listing changed files requests no diffs until one is opened', async () => {
  const { result } = await renderController(project('one'));
  assert.deepEqual(diffCalls, []);

  await act(() => result.current.loadFileDiff('scripts/a.mjs'));

  assert.deepEqual(diffCalls, [{ projectId: 'one', filePath: 'scripts/a.mjs' }]);
  assert.deepEqual(result.current.gitDiff, { 'scripts/a.mjs': '+scripts/a.mjs v1' });
});

test('a refresh reloads opened diffs that are still changed, and only those', async () => {
  const { result } = await renderController(project('one'));
  await act(() => result.current.loadFileDiff('scripts/a.mjs'));
  await act(() => result.current.loadFileDiff('scripts/b.mjs'));
  diffCalls.length = 0;
  diffVersion = 2;

  statusResponse = { branch: 'main', hasCommits: true, untracked: ['scripts/a.mjs', 'scripts/c.mjs'] };
  act(() => result.current.refreshAll());

  await waitFor(() => assert.equal(result.current.gitDiff['scripts/a.mjs'], '+scripts/a.mjs v2'));
  assert.deepEqual(diffCalls, [{ projectId: 'one', filePath: 'scripts/a.mjs' }]);
});

test('opened diffs survive a new object for the same project but not a project switch', async () => {
  const { result, rerender } = await renderController(project('one'));
  await act(() => result.current.loadFileDiff('scripts/a.mjs'));
  diffVersion = 2;

  // The sidebar replaces project objects when it re-syncs; the row stays open.
  rerender({ selectedProject: project('one') });
  await waitFor(() => assert.equal(result.current.gitDiff['scripts/a.mjs'], '+scripts/a.mjs v2'));

  diffCalls.length = 0;
  rerender({ selectedProject: project('two') });
  await waitFor(() => assert.ok(result.current.gitStatus));
  assert.deepEqual(diffCalls, []);
  assert.deepEqual(result.current.gitDiff, {});
});

test('a slow diff response never replaces the one a later request loaded', async () => {
  const { result } = await renderController(project('one'));
  holdDiffs = true;
  let opened: Promise<void> | undefined;
  act(() => { opened = result.current.loadFileDiff('scripts/a.mjs'); });
  act(() => result.current.refreshAll());
  await waitFor(() => assert.equal(heldDiffs.length, 2));

  await act(async () => heldDiffs[1]({ diff: '+newer' }));
  await waitFor(() => assert.equal(result.current.gitDiff['scripts/a.mjs'], '+newer'));
  await act(async () => { heldDiffs[0]({ diff: '+older' }); await opened; });

  assert.equal(result.current.gitDiff['scripts/a.mjs'], '+newer');
});

test('a diff requested before leaving a project is dropped after coming back to it', async () => {
  const { result, rerender } = await renderController(project('one'));
  holdDiffs = true;
  let opened: Promise<void> | undefined;
  act(() => { opened = result.current.loadFileDiff('scripts/a.mjs'); });

  rerender({ selectedProject: project('two') });
  rerender({ selectedProject: project('one') });
  await waitFor(() => assert.ok(result.current.gitStatus));
  await act(async () => { heldDiffs[0]({ diff: '+from the earlier visit' }); await opened; });

  assert.deepEqual(result.current.gitDiff, {});
});

test('a diff that cannot be loaded is reported for its row', async () => {
  const { result } = await renderController(project('one'));
  holdDiffs = true;
  let opened: Promise<void> | undefined;
  act(() => { opened = result.current.loadFileDiff('scripts/a.mjs'); });
  await act(async () => { heldDiffs[0]({ error: 'ENOENT' }); await opened; });

  assert.deepEqual(result.current.gitDiffErrors, { 'scripts/a.mjs': 'ENOENT' });
  assert.deepEqual(result.current.gitDiff, {});
});

test('a failed refresh replaces the diff with the error, and a retry clears the error', async () => {
  const { result } = await renderController(project('one'));
  await act(() => result.current.loadFileDiff('scripts/a.mjs'));
  assert.deepEqual(result.current.gitDiff, { 'scripts/a.mjs': '+scripts/a.mjs v1' });

  holdDiffs = true;
  act(() => result.current.refreshAll());
  await waitFor(() => assert.equal(heldDiffs.length, 1));
  await act(async () => heldDiffs[0]({ error: 'EACCES' }));
  await waitFor(() => assert.deepEqual(result.current.gitDiffErrors, { 'scripts/a.mjs': 'EACCES' }));
  assert.deepEqual(result.current.gitDiff, {});

  // The row shows its spinner again while the retry runs.
  let retried: Promise<void> | undefined;
  act(() => { retried = result.current.loadFileDiff('scripts/a.mjs'); });
  assert.deepEqual(result.current.gitDiffErrors, {});
  await act(async () => { heldDiffs[1]({ diff: '+recovered' }); await retried; });
  assert.deepEqual(result.current.gitDiff, { 'scripts/a.mjs': '+recovered' });
  assert.deepEqual(result.current.gitDiffErrors, {});
});

for (const action of ['discardChanges', 'deleteUntrackedFile'] as const) {
  test(`${action} shows why the server refused, and reloads the outdated list`, async () => {
    const { result } = await renderController(project('one'));
    removalResponse = { error: '"scripts/a.mjs" is not listed' };
    statusResponse = { branch: 'main', hasCommits: true, untracked: ['scripts/b.mjs'] };

    await act(() => result.current[action]('scripts/a.mjs'));

    assert.equal(result.current.operationError, '"scripts/a.mjs" is not listed');
    await waitFor(() => assert.deepEqual(result.current.gitStatus?.untracked, ['scripts/b.mjs']));
  });

  test(`${action} does not show a late refusal in the project opened since`, async () => {
    const { result, rerender } = await renderController(project('one'));
    let refuse: (payload: { error: string }) => void = () => {};
    removalResponse = new Promise((resolve) => { refuse = resolve; });
    let removed: Promise<void> | undefined;
    act(() => { removed = result.current[action]('scripts/a.mjs'); });

    rerender({ selectedProject: project('two') });
    await waitFor(() => assert.ok(result.current.gitStatus));
    await act(async () => { refuse({ error: 'refused in project one' }); await removed; });

    assert.equal(result.current.operationError, null);
  });
}
