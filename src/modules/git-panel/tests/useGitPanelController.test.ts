import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import type { GitStatusResponse, Project } from '@/shared/types';

/**
 * When the Changes tab asks for diffs. Status lists every file of a new folder,
 * so a diff request per listed file would flood the server; only rows the user
 * opened may cost a request.
 */

const diffCalls: { projectId: string; filePath: string }[] = [];
let statusResponse: GitStatusResponse = {};
// Bumped by tests to tell a reloaded diff from the one loaded first.
let diffVersion = 1;

vi.mock('@/shared/hooks/useSelectedProvider', () => ({ useSelectedProvider: () => 'claude' }));

vi.mock('@/shared/api', () => ({
  api: {
    git: {
      status: async () => ({ json: async () => statusResponse }),
      branches: async () => ({ json: async () => ({ branches: ['main'] }) }),
      remoteStatus: async () => ({ json: async () => ({ hasRemote: false }) }),
      diff: async (projectId: string, filePath: string) => {
        diffCalls.push({ projectId, filePath });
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
