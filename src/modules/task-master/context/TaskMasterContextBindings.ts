import { createContext, useContext } from 'react';

import type { Project, TaskMasterProject, TaskMasterProjectInfo, TaskMasterTask } from '@/shared/types';

/** What may be handed to setCurrentProject: a TaskMaster-enriched project, a plain project, or null to clear the selection. */
export type TaskMasterProjectInput = TaskMasterProject | Project | null;

/** A failed TaskMaster operation recorded for display, naming the operation that failed and when the failure happened. */
export type TaskMasterContextError = {
  message: string;
  context: string;
  timestamp: string;
};

/** Detailed status of the TaskMaster MCP server, including its configuration, API-key availability and the reason it is unusable, or null while the status is unknown. */
export type TaskMasterMcpStatus = {
  hasMCPServer?: boolean;
  isConfigured?: boolean;
  hasApiKeys?: boolean;
  scope?: string;
  config?: {
    command?: string;
    args?: string[];
    url?: string;
    envVars?: string[];
    type?: string;
  };
  reason?: string;
  [key: string]: unknown;
} | null;

export type TaskMasterWebSocketMessage = {
  type?: string;
  // Post-migration TaskMaster broadcasts identify projects by `projectId`.
  projectId?: string;
  [key: string]: unknown;
};

export type TaskMasterContextValue = {
  currentProject: TaskMasterProject | null;
  projectTaskMaster: TaskMasterProjectInfo | null;
  mcpServerStatus: TaskMasterMcpStatus;
  tasks: TaskMasterTask[];
  nextTask: TaskMasterTask | null;
  isLoadingTasks: boolean;
  isLoadingMCP: boolean;
  error: TaskMasterContextError | null;
  setCurrentProject: (project: TaskMasterProjectInput) => void;
  refreshTasks: () => Promise<void>;
  refreshMCPStatus: () => Promise<void>;
  clearError: () => void;
};

export const TaskMasterContext = createContext<TaskMasterContextValue | null>(null);

export function useTaskMaster() {
  const context = useContext(TaskMasterContext);
  if (!context) {
    throw new Error('useTaskMaster must be used within a TaskMasterProvider');
  }
  return context;
}
