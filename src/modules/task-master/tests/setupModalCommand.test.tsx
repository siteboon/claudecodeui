import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

/**
 * The setup shell runs inside the project, where `npx task-master` prefers a
 * program the repository ships. The modal only starts the command the server
 * built for the installed CLI.
 */
let initCommand: string | null = null;
const startedCommands: Array<string | null | undefined> = [];

vi.mock('@/modules/shell', () => ({
  Shell: ({ initialCommand }: { initialCommand?: string | null }) => {
    startedCommands.push(initialCommand);
    return <div data-testid="shell" />;
  },
}));
vi.mock('@/modules/task-master/context/TasksSettingsContext', () => ({
  useTasksSettings: () => ({ installationStatus: { installation: { isInstalled: initCommand !== null, initCommand } } }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const { default: TaskMasterSetupModal } = await import('@/modules/task-master/modals/TaskMasterSetupModal');

const renderModal = () => render(
  <TaskMasterSetupModal isOpen project={{ projectId: 'p1', displayName: 'Repo' } as never} onClose={() => undefined} />,
);

beforeEach(() => {
  startedCommands.length = 0;
});

test('the shell runs the installed CLI by its path', () => {
  initCommand = "'/usr/local/bin/task-master' init";
  renderModal();

  assert.deepEqual(startedCommands, [initCommand]);
});

test('without an installed CLI nothing is started and the install command is shown', () => {
  initCommand = null;
  renderModal();

  assert.equal(screen.queryByTestId('shell'), null);
  assert.deepEqual(startedCommands, []);
  assert.ok(screen.getByText('settings:tasks.notInstalled.installCommand'));
});
