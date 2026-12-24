import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { GitOperationResponse, Project } from '@/shared/types';

/** A failed git operation has to reach the banner, with the reason the server gave. */

let answer: GitOperationResponse = {};

vi.mock('@/shared/api', () => ({
  api: {
    git: new Proxy({}, {
      get: () => () => Promise.resolve({ ok: true, json: async () => answer }),
    }),
  },
}));

const project = { projectId: 'project-1' } as Project;

beforeEach(() => {
  answer = {};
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
