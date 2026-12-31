import type { ProjectSortOrder } from '@/shared/types';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

export const readProjectSortOrder = (): ProjectSortOrder => {
  const stored = readUserPreference<ProjectSortOrder>('projectSortOrder', 'name');
  return stored === 'date' || stored === 'manual' ? stored : 'name';
};

export const writeProjectSortOrder = (order: ProjectSortOrder): void => {
  writeUserPreference('projectSortOrder', order);
};

/** The project ids in the order the user dragged them into; ids of deleted projects may still be listed. */
export const readProjectManualOrder = (): string[] => {
  const stored: unknown = readUserPreference<unknown>('projectManualOrder', []);
  return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string') : [];
};

export const writeProjectManualOrder = (projectIds: string[]): void => {
  writeUserPreference('projectManualOrder', projectIds);
};

const LEGACY_STARRED_PROJECTS_STORAGE_KEY = 'starredProjects';

/**
 * Reads legacy project stars from localStorage (used only for one-time migration to backend).
 */
export const readLegacyStarredProjectIds = (): string[] => {
  try {
    const saved = localStorage.getItem(LEGACY_STARRED_PROJECTS_STORAGE_KEY);
    if (!saved) {
      return [];
    }

    const parsed = JSON.parse(saved) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .map((value) => String(value).trim())
      .filter((value) => value.length > 0);
  } catch {
    return [];
  }
};

/**
 * Clears the legacy localStorage stars key after migration to backend completes.
 */
export const clearLegacyStarredProjectIds = () => {
  try {
    localStorage.removeItem(LEGACY_STARRED_PROJECTS_STORAGE_KEY);
  } catch {
    // Keep UI responsive even if storage is unavailable.
  }
};
