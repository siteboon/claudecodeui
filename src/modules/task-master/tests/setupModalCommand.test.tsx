import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

/**
 * The setup shell runs inside the project, where `npx task-master` prefers a
 * program the repository ships. The modal only starts the command the server
 * built for the installed CLI.
 */
let settings: { installationStatus: unknown; isCheckingInstallation: boolean } = {
  installationStatus: null,
  isCheckingInstallation: false,
};
const startedCommands: Array<string | null | undefined> = [];

vi.mock('@/modules/shell', () => ({
  Shell: ({ initialCommand }: { initialCommand?: string | null }) => {
    startedCommands.push(initialCommand);
    return <div data-testid="shell" />;
  },
}));
vi.mock('@/modules/task-master/context/TasksSettingsContext', () => ({
  useTasksSettings: () => settings,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const { default: TaskMasterSetupModal } = await import('@/modules/task-master/modals/TaskMasterSetupModal');

const renderModal = () => render(
  <TaskMasterSetupModal isOpen project={{ projectId: 'p1', displayName: 'Repo' } as never} onClose={() => undefined} />,
);

beforeEach(() => {
  startedCommands.length = 0;
});

const reported = (installation: Record<string, unknown>) => ({
  installationStatus: { installation },
  isCheckingInstallation: false,
});

test('the shell runs the installed CLI by its path', () => {
  const initCommand = "'/usr/local/bin/task-master' init";
  settings = reported({ isInstalled: true, initCommand });
  renderModal();

  assert.deepEqual(startedCommands, [initCommand]);
});

test('without an installed CLI nothing is started and the install command is shown', () => {
  settings = reported({ isInstalled: false, initCommand: null });
  renderModal();

  assert.equal(screen.queryByTestId('shell'), null);
  assert.deepEqual(startedCommands, []);
  assert.ok(screen.getByText('settings:tasks.notInstalled.installCommand'));
});

test('while the installation is being checked, neither a shell nor the install command is shown', () => {
  settings = { installationStatus: null, isCheckingInstallation: true };
  renderModal();

  assert.deepEqual(startedCommands, []);
  assert.ok(screen.getByRole('status'));
  assert.equal(screen.queryByText('settings:tasks.notInstalled.installCommand'), null);
});

test('a failed installation check is reported as such, not as a missing CLI', () => {
  settings = { installationStatus: null, isCheckingInstallation: false };
  renderModal();

  assert.deepEqual(startedCommands, []);
  assert.ok(screen.getByText('setupModal.statusUnavailable'));
  assert.equal(screen.queryByText('settings:tasks.notInstalled.installCommand'), null);
});
