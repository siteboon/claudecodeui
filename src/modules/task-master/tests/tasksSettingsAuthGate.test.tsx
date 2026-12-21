import assert from 'node:assert/strict';

import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

/**
 * TasksSettingsProvider is mounted above the login gate. It used to check the
 * TaskMaster install on mount regardless of auth, so every logged-out load drew
 * a 401 that the client reported as "Your session expired", and a fresh login
 * kept TaskMaster marked not installed until a reload.
 */

const installedResponse = () => ({
  ok: true,
  json: async () => ({ isReady: true, installation: { isInstalled: true } }),
});

const installationStatus = vi.fn(async () => installedResponse());

vi.mock('@/shared/api', () => ({
  api: { taskmaster: { installationStatus } },
}));

// Swapped between renders; each value is a stable object so `user` keeps its
// identity across re-renders of the same auth state.
const LOGGED_OUT = { user: null, token: null, isLoading: false };
const LOGGED_IN = { user: { id: 1, username: 'u' }, token: 'token', isLoading: false };
const LOGGED_IN_OTHER = { user: { id: 2, username: 'v' }, token: 'token-2', isLoading: false };
let auth: typeof LOGGED_OUT | typeof LOGGED_IN | typeof LOGGED_IN_OTHER = LOGGED_OUT;

vi.mock('@/modules/auth', () => ({
  useAuth: () => auth,
}));

const { TasksSettingsProvider, useTasksSettings } = await import('@/modules/task-master/context/TasksSettingsContext');

const InstalledProbe = () => {
  const { isTaskMasterInstalled, isCheckingInstallation } = useTasksSettings();
  return (
    <span data-testid="probe">
      {`${String(isTaskMasterInstalled)}/${String(isCheckingInstallation)}`}
    </span>
  );
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  installationStatus.mockReset();
  installationStatus.mockImplementation(async () => installedResponse());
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

test('a check from an earlier sign-in that fails late does not overwrite the current result', async () => {
  let failFirstCheck: (error: Error) => void = () => {};
  installationStatus.mockImplementationOnce(
    () => new Promise((_resolve, reject) => {
      failFirstCheck = reject;
    }),
  );

  auth = LOGGED_IN;
  const tree = () => (
    <TasksSettingsProvider>
      <InstalledProbe />
    </TasksSettingsProvider>
  );
  const { rerender } = render(tree());
  await waitFor(() => assert.equal(installationStatus.mock.calls.length, 1));

  // Sign out and straight back in as someone else while the first check hangs.
  auth = LOGGED_OUT;
  rerender(tree());
  auth = LOGGED_IN_OTHER;
  rerender(tree());
  await waitFor(() => assert.equal(screen.getByTestId('probe').textContent, 'true/false'));

  await act(async () => {
    failFirstCheck(new Error('network'));
    await settle();
  });

  assert.equal(installationStatus.mock.calls.length, 2);
  assert.equal(screen.getByTestId('probe').textContent, 'true/false');
});
