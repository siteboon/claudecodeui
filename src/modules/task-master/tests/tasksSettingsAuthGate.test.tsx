import assert from 'node:assert/strict';

import { render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

/**
 * TasksSettingsProvider is mounted above the login gate. It used to check the
 * TaskMaster install on mount regardless of auth, so every logged-out load drew
 * a 401 that the client reported as "Your session expired", and a fresh login
 * kept TaskMaster marked not installed until a reload.
 */

const installationStatus = vi.fn(async () => ({
  ok: true,
  json: async () => ({ isReady: true, installation: { isInstalled: true } }),
}));

vi.mock('@/shared/api', () => ({
  api: { taskmaster: { installationStatus } },
}));

// Swapped between renders; each value is a stable object so `user` keeps its
// identity across re-renders of the same auth state.
const LOGGED_OUT = { user: null, token: null, isLoading: false };
const LOGGED_IN = { user: { id: 1, username: 'u' }, token: 'token', isLoading: false };
let auth: typeof LOGGED_OUT | typeof LOGGED_IN = LOGGED_OUT;

vi.mock('@/modules/auth', () => ({
  useAuth: () => auth,
}));

const { TasksSettingsProvider } = await import('@/modules/task-master/context/TasksSettingsContext');

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  installationStatus.mockClear();
  auth = LOGGED_OUT;
});

test('does not check the TaskMaster install while nobody is signed in, then checks on login', async () => {
  const { rerender } = render(<TasksSettingsProvider>{null}</TasksSettingsProvider>);
  await settle();
  assert.equal(installationStatus.mock.calls.length, 0);

  auth = LOGGED_IN;
  rerender(<TasksSettingsProvider>{null}</TasksSettingsProvider>);
  await waitFor(() => assert.equal(installationStatus.mock.calls.length, 1));
});
