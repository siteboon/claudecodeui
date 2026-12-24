import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { GitOperationResponse, Project } from '@/shared/types';

/** A failed git operation has to reach the banner, with the reason the server gave. */

let answer: GitOperationResponse = {};
// Set to hold back the commit answer until the test releases it.
let commitGate: Promise<void> | null = null;

vi.mock('@/shared/api', () => ({
  api: {
    git: new Proxy({}, {
      get: (_target, name) => async () => {
        if (name === 'commit') {
          await commitGate;
        }
        return { ok: true, json: async () => answer };
      },
    }),
  },
}));

const project = { projectId: 'project-1' } as Project;

beforeEach(() => {
  answer = {};
  commitGate = null;
});

const renderController = async () => {
  const { useGitPanelController } = await import('@/modules/git-panel/hooks/useGitPanelController');
  return renderHook(() => useGitPanelController({ selectedProject: project, activeView: 'changes' }));
};

test.each([
  ['handlePush', { error: 'Push failed', details: 'remote: secret found' }],
  ['handlePull', { error: 'Pull failed', details: 'remote: not allowed' }],
  ['handleFetch', { error: 'Fetch failed', details: 'remote: not allowed' }],
  ['handlePublish', { error: 'Publish failed', details: 'remote: not allowed' }],
  ['createInitialCommit', { error: 'Initial commit failed', details: 'Please tell me who you are.' }],
] as const)('%s shows why it failed', async (operation, failure) => {
  const { result } = await renderController();
  answer = failure;

  await act(async () => {
    await result.current[operation]();
  });

  await waitFor(() => assert.equal(result.current.operationError, `${failure.error}: ${failure.details}`));
});

test('a failed commit shows why it failed, and the next one clears it', async () => {
  const { result } = await renderController();
  answer = { error: 'Commit failed', details: 'eslint: 2 errors' };

  await act(async () => {
    assert.equal(await result.current.commitChanges('message', ['a.txt']), false);
  });
  await waitFor(() => assert.equal(result.current.operationError, 'Commit failed: eslint: 2 errors'));

  answer = { success: true };
  await act(async () => {
    assert.equal(await result.current.commitChanges('message', ['a.txt']), true);
  });
  assert.equal(result.current.operationError, null);
});

test('a commit that fails after a project change does not reach the other project', async () => {
  const { useGitPanelController } = await import('@/modules/git-panel/hooks/useGitPanelController');
  const { result, rerender } = renderHook(
    ({ selectedProject }) => useGitPanelController({ selectedProject, activeView: 'changes' }),
    { initialProps: { selectedProject: project } },
  );
  let release = () => {};
  commitGate = new Promise((resolve) => { release = resolve; });

  let commit: Promise<boolean> | undefined;
  act(() => {
    commit = result.current.commitChanges('message', ['a.txt']);
  });
  rerender({ selectedProject: { projectId: 'project-2' } as Project });
  answer = { error: 'Commit failed', details: 'eslint: 2 errors' };

  await act(async () => {
    release();
    assert.equal(await commit, false);
  });
  assert.equal(result.current.operationError, null);
});

test('an operation of the previous project leaves the banner of the next one alone', async () => {
  const { useGitPanelController } = await import('@/modules/git-panel/hooks/useGitPanelController');
  const { result, rerender } = renderHook(
    ({ selectedProject }) => useGitPanelController({ selectedProject, activeView: 'changes' }),
    { initialProps: { selectedProject: project } },
  );
  // What an open confirmation dialog still holds after the project changed.
  const previous = result.current;
  rerender({ selectedProject: { projectId: 'project-2' } as Project });

  answer = { error: 'Push failed', details: 'remote: not allowed' };
  await act(async () => {
    await result.current.handlePush();
  });
  await waitFor(() => assert.equal(result.current.operationError, 'Push failed: remote: not allowed'));

  answer = { success: true };
  for (const operation of [
    previous.handleFetch,
    previous.handlePull,
    previous.handlePush,
    previous.handlePublish,
    previous.createInitialCommit,
    () => previous.commitChanges('message', ['a.txt']),
  ]) {
    await act(async () => {
      await operation();
    });
    assert.equal(result.current.operationError, 'Push failed: remote: not allowed');
  }
});
