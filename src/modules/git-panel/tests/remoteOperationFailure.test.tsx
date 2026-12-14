import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useGitPanelController } from '@/modules/git-panel/hooks/useGitPanelController';
import { describeRemoteOperationFailure } from '@/modules/git-panel/utils/gitPanelUtils';
import type { Project } from '@/shared/types';

// What the server answers when a Forgejo remote refuses a push or publish.
const REJECTED_TOKEN = {
  error: 'Authentication failed',
  details: 'The remote rejected the credentials (wrong, expired or revoked). For a Forgejo repository, replace '
    + 'the token stored for its instance in Settings > API & Tokens; otherwise update your git credential helper.',
};
const MISSING_TOKEN = {
  error: 'Fetch failed',
  details: 'The remote asked for credentials and none were available. For a Forgejo repository, add a token '
    + 'for its instance in Settings > API & Tokens; otherwise configure a git credential helper or use an SSH remote.',
};

describe('describeRemoteOperationFailure', () => {
  it('follows the headline with the explanation that says what to do', () => {
    expect(describeRemoteOperationFailure(REJECTED_TOKEN, 'Push failed'))
      .toBe(`Authentication failed: ${REJECTED_TOKEN.details}`);
  });

  it('uses the fallback headline when the server names none', () => {
    expect(describeRemoteOperationFailure({}, 'Publish failed')).toBe('Publish failed');
    expect(describeRemoteOperationFailure({ details: 'the remote hung up' }, 'Pull failed'))
      .toBe('Pull failed: the remote hung up');
  });

  it('does not repeat an explanation that is only the headline again', () => {
    expect(describeRemoteOperationFailure({ error: 'Push rejected', details: ' Push rejected ' }, 'Push failed'))
      .toBe('Push rejected');
  });

  it('flattens git\'s raw output to one line and cuts a long one', () => {
    const rawGitOutput = `Command failed: git push origin main\nremote: Repository not found\n${'x'.repeat(600)}`;
    const message = describeRemoteOperationFailure({ error: 'Push failed', details: rawGitOutput }, 'Push failed');

    expect(message.startsWith('Push failed: Command failed: git push origin main remote: Repository not found x')).toBe(true);
    expect(message.includes('\n')).toBe(false);
    expect(message.endsWith('…')).toBe(true);
    expect(message.length).toBe('Push failed: '.length + 400);
  });
});

describe('the Source Control panel shows why a remote operation failed', () => {
  const project = { projectId: 'project-1', displayName: 'Repo', fullPath: '/workspace/repo' } as Project;
  // The reply of each POST the test triggers; every other request succeeds empty.
  let replies: Record<string, { status: number; body: unknown }>;

  beforeEach(() => {
    localStorage.clear();
    replies = {};
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const route = new URL(url, 'http://localhost').pathname;
      const reply = replies[route] ?? { status: 200, body: { branch: 'main' } };
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const renderController = async () => {
    const rendered = renderHook(() => useGitPanelController({ selectedProject: project, activeView: 'changes' }));
    await waitFor(() => expect(rendered.result.current.isLoading).toBe(false));
    return rendered;
  };

  it.each([
    ['fetch', '/api/git/fetch', 'handleFetch', MISSING_TOKEN, 'Fetch failed: The remote asked for credentials'],
    ['pull', '/api/git/pull', 'handlePull', REJECTED_TOKEN, 'Authentication failed: The remote rejected the credentials'],
    ['push', '/api/git/push', 'handlePush', REJECTED_TOKEN, 'Authentication failed: The remote rejected the credentials'],
  ] as const)('a failed %s shows the headline and where the Forgejo token is fixed', async (_name, route, handler, reply, expectedStart) => {
    replies[route] = { status: 500, body: reply };
    const { result } = await renderController();

    await act(() => result.current[handler]());

    expect(result.current.operationError?.startsWith(expectedStart)).toBe(true);
    expect(result.current.operationError).toContain('Settings > API & Tokens');
  });

  it('a failed publish is shown instead of only being logged', async () => {
    replies['/api/git/publish'] = { status: 500, body: REJECTED_TOKEN };
    const { result } = await renderController();
    expect(result.current.operationError).toBeNull();

    await act(() => result.current.handlePublish());

    expect(result.current.operationError).toBe(`Authentication failed: ${REJECTED_TOKEN.details}`);
    expect(result.current.isPublishing).toBe(false);
  });

  it('a publish refused before git ran shows the server\'s reason', async () => {
    replies['/api/git/publish'] = {
      status: 400,
      body: { error: 'No remote repository configured. Add a remote with: git remote add origin <url>' },
    };
    const { result } = await renderController();

    await act(() => result.current.handlePublish());

    expect(result.current.operationError).toBe('No remote repository configured. Add a remote with: git remote add origin <url>');
  });

  it('a successful push leaves no error', async () => {
    replies['/api/git/push'] = { status: 200, body: { success: true, output: 'Push completed successfully' } };
    const { result } = await renderController();

    await act(() => result.current.handlePush());

    expect(result.current.operationError).toBeNull();
  });
});
