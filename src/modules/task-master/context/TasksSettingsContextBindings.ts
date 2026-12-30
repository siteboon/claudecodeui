import { createContext, useContext } from 'react';
import type { Dispatch, SetStateAction } from 'react';

export type TaskMasterInstallationStatus = {
  isReady?: boolean;
  installation?: {
    isInstalled?: boolean;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export type TasksSettingsContextValue = {
  tasksEnabled: boolean;
  setTasksEnabled: Dispatch<SetStateAction<boolean>>;
  toggleTasksEnabled: () => void;
  isTaskMasterInstalled: boolean | null;
  isTaskMasterReady: boolean | null;
  installationStatus: TaskMasterInstallationStatus | null;
  isCheckingInstallation: boolean;
};

/**
 * Tasks are off unless the user turns them on. The feature depends on an
 * external TaskMaster install, so defaulting it on put a Tasks tab and a chat
 * banner in front of everyone who had never heard of it.
 */
export const TASKS_ENABLED_DEFAULT = false;

export const TasksSettingsContext = createContext<TasksSettingsContextValue>({
  tasksEnabled: TASKS_ENABLED_DEFAULT,
  setTasksEnabled: () => {},
  toggleTasksEnabled: () => {},
  isTaskMasterInstalled: null,
  isTaskMasterReady: null,
  installationStatus: null,
  isCheckingInstallation: true
});

export const useTasksSettings = () => {
  const context = useContext(TasksSettingsContext);
  if (!context) {
    throw new Error('useTasksSettings must be used within a TasksSettingsProvider');
  }
  return context;
};
