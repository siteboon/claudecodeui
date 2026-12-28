import assert from 'node:assert/strict';

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { playSessionNotification } from '@/shared/spokenSessionNames';
import { installFakeSpeechSynthesis } from '@/shared/tests/fakeSpeechSynthesis';
import type { Project, ProjectSession } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * Chat holds only the viewed session, so the projects state shares its list
 * with the spoken session names, and the run end of any loaded session can be named.
 * The list is withdrawn when the state goes away, so a later user never hears
 * an earlier user's session names.
 */

const projectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
    // Turning the option on queues the preference store's server write.
    user: { savePreferences: () => Promise.resolve(new Response('{}')) },
  },
}));

const sessions: ProjectSession[] = [
  { id: 'session-1', summary: 'Factory', __provider: 'claude' },
  { id: 'session-2', summary: 'Paper', __provider: 'codex' },
];

const project: Project = {
  projectId: 'olapevolve',
  path: '/repo/olapevolve',
  fullPath: '/repo/olapevolve',
  displayName: 'olapevolve',
  isStarred: false,
  sessions,
  sessionMeta: { hasMore: false, total: sessions.length },
};

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  resetUserPreferences();
});

test('shares its list while mounted, and withdraws it with any waiting name', async () => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  const heard = installFakeSpeechSynthesis();
  writeUserPreference('uiPreferences', { speakSessionNames: true });

  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const { result, unmount } = renderHook(() =>
    useProjectsState({
      sessionId: undefined,
      navigate: vi.fn(),
      subscribe: () => () => {},
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });

  void playSessionNotification({ event: 'finished', sessionId: 'session-2' });
  await waitFor(() => {
    assert.deepEqual(heard.map((utterance) => utterance.text), ['olapevolve, Paper']);
  });

  // A name that is still waiting when the state unmounts is dropped too.
  void playSessionNotification({ event: 'finished', sessionId: 'session-1' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  unmount();
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.deepEqual(heard.map((utterance) => utterance.text), ['olapevolve, Paper']);
});
