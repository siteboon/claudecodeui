import { useState } from 'react';
import { Plus, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';
import { Shell } from '@/modules/shell';
import { useTasksSettings } from '@/modules/task-master/context/TasksSettingsContext';
import type { TaskMasterProject } from '@/shared/types';

type TaskMasterSetupModalProps = {
  isOpen: boolean;
  project: TaskMasterProject | null;
  onClose: () => void;
  onAfterClose?: (() => void) | null;
};

/** Rendered by TaskBoard and NextTaskBanner to run TaskMaster initialisation for a project in an embedded shell. */
export default function TaskMasterSetupModal({ isOpen, project, onClose, onAfterClose = null }: TaskMasterSetupModalProps) {
  const { t } = useTranslation(['tasks', 'settings', 'common']);
  const { installationStatus, isCheckingInstallation } = useTasksSettings();
  const [isTaskMasterComplete, setIsTaskMasterComplete] = useState(false);

  // The shell runs in the project, where npx prefers a task-master program the
  // repository ships. Only the CLI the server found is started, by its path.
  const initCommand = installationStatus?.installation?.initCommand ?? null;
  // The install instructions need a status that says so; a pending or failed
  // check says nothing about the CLI.
  const isReportedMissing = installationStatus?.installation?.isInstalled === false;

  if (!isOpen || !project) {
    return null;
  }

  const closeModal = () => {
    onClose();
    setIsTaskMasterComplete(false);

    // Delay refresh slightly so the CLI has time to flush writes to disk.
    window.setTimeout(() => {
      onAfterClose?.();
    }, 800);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-4 pt-16 backdrop-blur-sm">
      <div className="flex h-[600px] w-full max-w-4xl flex-col rounded-lg border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900">
        <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-100 dark:bg-blue-900/50">
              <Terminal className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white">{t('setupModal.title')}</h2>
              <p className="text-sm text-gray-500 dark:text-gray-400">{t('setupModal.subtitle', { projectName: project.displayName })}</p>
            </div>
          </div>

          <button
            onClick={closeModal}
            className="rounded-md p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-300"
            title="Close"
          >
            <Plus className="h-5 w-5 rotate-45" />
          </button>
        </div>

        <div className="flex-1 p-4">
          {initCommand ? (
            <div className="h-full overflow-hidden rounded-lg bg-black">
              <Shell
                selectedProject={project}
                selectedSession={null}
                initialCommand={initCommand}
                isPlainShell
                isActive
                onProcessComplete={(exitCode) => {
                  if (exitCode === 0) {
                    setIsTaskMasterComplete(true);
                  }
                }}
              />
            </div>
          ) : isCheckingInstallation ? (
            <div role="status" className="text-sm text-gray-500 dark:text-gray-400">{t('common:status.loading')}</div>
          ) : isReportedMissing ? (
            <div role="alert" className="space-y-3 text-sm text-gray-900 dark:text-white">
              <p className="font-medium">{t('settings:tasks.notInstalled.title')}</p>
              <p className="text-gray-500 dark:text-gray-400">{t('settings:tasks.notInstalled.description')}</p>
              <code className="block rounded-lg bg-gray-100 p-3 font-mono dark:bg-gray-800">{t('settings:tasks.notInstalled.installCommand')}</code>
              <p className="text-gray-500 dark:text-gray-400">{t('settings:tasks.notInstalled.steps.restart')}</p>
            </div>
          ) : (
            <div role="alert" className="text-sm text-gray-900 dark:text-white">{t('setupModal.statusUnavailable')}</div>
          )}
        </div>

        <div className="border-t border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800/50">
          <div className="flex items-center justify-between">
            <div className="text-sm text-gray-600 dark:text-gray-400">
              {isTaskMasterComplete ? (
                <span className="flex items-center gap-2 text-green-600 dark:text-green-400">
                  <span className="h-2 w-2 rounded-full bg-green-500" />
                  {t('setupModal.completed')}
                </span>
              ) : (
                initCommand && t('setupModal.willStart')
              )}
            </div>

            <button
              onClick={closeModal}
              className={cn(
                'px-4 py-2 text-sm font-medium rounded-md transition-colors',
                isTaskMasterComplete
                  ? 'bg-green-600 hover:bg-green-700 text-white'
                  : 'text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-600',
              )}
            >
              {isTaskMasterComplete ? t('setupModal.closeContinueButton') : t('setupModal.closeButton')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
