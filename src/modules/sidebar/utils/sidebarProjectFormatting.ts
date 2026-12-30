import type { TFunction } from 'i18next';

import type {
  LLMProvider,
  Project,
  ProjectSession,
  ProjectSortOrder,
  SessionWithProvider,
  SettingsProject,
} from '@/shared/types';

// Presentation data the sidebar derives from a session before rendering its row.
type SessionViewModel = {
  isActive: boolean;
  sessionName: string;
  sessionTime: string;
  messageCount: number;
};

/**
 * Trailing path segment of a project's full path, tolerant of both `/` and `\`
 * separators so paths recorded on different machines (macOS/Linux vs Windows)
 * produce the same key for the same project folder name.
 */
export const getProjectGroupKey = (project: Project): string => {
  const fullPath = String(project.fullPath || project.path || '').replace(/\\/g, '/');
  const segments = fullPath.split('/').filter((segment) => segment.length > 0);
  return segments[segments.length - 1] || project.displayName || project.projectId;
};

const rawProjectPath = (project: Project): string => String(project.fullPath || project.path || '');

/**
 * Location hint for each project under one group header, keyed by projectId.
 * Every project in a group ends in the same folder name, and synced paths often
 * share a leading root and a trailing parent run too, so a fixed-length tail can
 * read the same for two rows. The hint keeps only the parent segments that differ
 * inside the group, marking the dropped shared prefix and suffix with `...`.
 */
export const getGroupPathHints = (projects: Project[]): Map<string, string> => {
  const parents = projects.map((project) =>
    rawProjectPath(project).split(/[\\/]+/).filter((segment) => segment.length > 0).slice(0, -1),
  );
  const minLength = Math.min(...parents.map((segments) => segments.length));
  const sameAt = (index: (segments: string[]) => number) =>
    parents.every((segments) => segments[index(segments)] === parents[0][index(parents[0])]);

  let prefix = 0;
  while (prefix < minLength && sameAt(() => prefix)) prefix += 1;
  let suffix = 0;
  while (suffix < minLength - prefix && sameAt((segments) => segments.length - 1 - suffix)) suffix += 1;

  const hints = new Map<string, string>();
  projects.forEach((project, index) => {
    const segments = parents[index];
    const middle = segments.slice(prefix, segments.length - suffix);
    if (middle.length === 0) {
      const raw = rawProjectPath(project).replace(/[\\/]+$/, '');
      const cut = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
      hints.set(project.projectId, cut > 0 ? raw.slice(0, cut) : raw.slice(0, 1) || raw);
      return;
    }
    hints.set(
      project.projectId,
      `${prefix > 0 ? '.../' : ''}${middle.join('/')}${suffix > 0 ? '/...' : ''}`,
    );
  });
  return hints;
};

export type ProjectGroup = {
  key: string;
  projects: Project[];
};

/**
 * Groups projects whose paths share the same trailing folder name, preserving
 * the incoming (already sorted) order by first occurrence. Purely visual: the
 * grouped projects keep their own identity, sessions and actions.
 */
export const groupProjectsByBasename = (projects: Project[]): ProjectGroup[] => {
  const groups = new Map<string, ProjectGroup>();

  for (const project of projects) {
    const key = getProjectGroupKey(project);
    const group = groups.get(key);
    if (group) {
      group.projects.push(project);
    } else {
      groups.set(key, { key, projects: [project] });
    }
  }

  return Array.from(groups.values());
};

export const formatCompactAge = (
  dateString: string | null | undefined,
  currentTime: Date,
): string => {
  if (!dateString) return '';

  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';

  const minutes = Math.floor(Math.max(0, currentTime.getTime() - date.getTime()) / 60000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}hr` : `${Math.floor(hours / 24)}d`;
};

const getCreatedTimestamp = (session: SessionWithProvider): string => {
  return String(session.createdAt || session.created_at || '');
};

const getUpdatedTimestamp = (session: SessionWithProvider): string => {
  return String(session.lastActivity || '');
};

const getSessionProvider = (session: ProjectSession): LLMProvider => {
  const provider = session.__provider ?? session.provider;
  return typeof provider === 'string' && provider.trim()
    ? provider as LLMProvider
    : 'claude';
};

const getSessionDate = (session: SessionWithProvider): Date => {
  return new Date(getUpdatedTimestamp(session) || getCreatedTimestamp(session) || 0);
};

const getSessionName = (session: SessionWithProvider, t: TFunction): string => {
  return session.summary || session.name || t('projects.newSession');
};

const getSessionTime = (session: SessionWithProvider): string => {
  return getUpdatedTimestamp(session) || getCreatedTimestamp(session);
};

export const createSessionViewModel = (
  session: SessionWithProvider,
  currentTime: Date,
  t: TFunction,
): SessionViewModel => {
  const sessionDate = getSessionDate(session);
  const diffInMinutes = Math.floor((currentTime.getTime() - sessionDate.getTime()) / (1000 * 60));

  return {
    isActive: diffInMinutes < 10,
    sessionName: getSessionName(session, t),
    sessionTime: getSessionTime(session),
    messageCount: Number(session.messageCount || 0),
  };
};

/**
 * Cached against the project object, not its id.
 *
 * Every sidebar render asks for each project's sessions, and this builds a new
 * array of new session objects. Without the cache the array is a different
 * reference each time, which is enough on its own to defeat the memo boundary
 * on every project and session row. `useProjectsState` always replaces a
 * project rather than mutating it, so a stale entry is unreachable: a changed
 * project is a different key.
 */
const sortedSessionsByProject = new WeakMap<Project, SessionWithProvider[]>();

export const getAllSessions = (project: Project): SessionWithProvider[] => {
  const cached = sortedSessionsByProject.get(project);
  if (cached) {
    return cached;
  }

  const sessions = (project.sessions || []).map((session) => ({
    ...session,
    __provider: getSessionProvider(session),
  })).sort(
    (a, b) => getSessionDate(b).getTime() - getSessionDate(a).getTime(),
  );

  sortedSessionsByProject.set(project, sessions);
  return sessions;
};

const getProjectLastActivity = (project: Project): Date => {
  const sessions = getAllSessions(project);
  if (sessions.length === 0) {
    return new Date(0);
  }

  return sessions.reduce((latest, session) => {
    const sessionDate = getSessionDate(session);
    return sessionDate > latest ? sessionDate : latest;
  }, new Date(0));
};

export const sortProjects = (
  projects: Project[],
  projectSortOrder: ProjectSortOrder,
): Project[] => {
  const byName = [...projects];

  byName.sort((projectA, projectB) => {
    // Star order now comes from backend `projects.isStarred`.
    const aStarred = Boolean(projectA.isStarred);
    const bStarred = Boolean(projectB.isStarred);

    if (aStarred && !bStarred) {
      return -1;
    }

    if (!aStarred && bStarred) {
      return 1;
    }

    if (projectSortOrder === 'date') {
      return getProjectLastActivity(projectB).getTime() - getProjectLastActivity(projectA).getTime();
    }

    return (projectA.displayName || projectA.projectId).localeCompare(projectB.displayName || projectB.projectId);
  });

  return byName;
};

export const filterProjects = (projects: Project[], searchFilter: string): Project[] => {
  const normalizedSearch = searchFilter.trim().toLowerCase();
  if (!normalizedSearch) {
    return projects;
  }

  return projects.filter((project) => {
    const displayName = (project.displayName || project.projectId).toLowerCase();
    // `project.path`/`fullPath` is the most useful search target now that the
    // folder-derived name is gone; fall back to displayName above.
    const searchPath = (project.path || project.fullPath || '').toLowerCase();
    return displayName.includes(normalizedSearch) || searchPath.includes(normalizedSearch);
  });
};

export const getTaskIndicatorStatus = (
  project: Project,
  mcpServerStatus: { hasMCPServer?: boolean; isConfigured?: boolean } | null,
) => {
  const projectConfigured = Boolean(project.taskmaster?.hasTaskmaster);
  const mcpConfigured = Boolean(mcpServerStatus?.hasMCPServer && mcpServerStatus?.isConfigured);

  if (projectConfigured && mcpConfigured) {
    return 'fully-configured';
  }

  if (projectConfigured) {
    return 'taskmaster-only';
  }

  if (mcpConfigured) {
    return 'mcp-only';
  }

  return 'not-configured';
};

export const normalizeProjectForSettings = (project: Project): SettingsProject => {
  const fallbackPath =
    typeof project.fullPath === 'string' && project.fullPath.length > 0
      ? project.fullPath
      : typeof project.path === 'string'
        ? project.path
        : '';

  // Legacy SettingsProject still expects a `name` field; use the projectId so
  // downstream consumers that rely on a stable identifier continue to work.
  return {
    name: project.projectId,
    displayName:
      typeof project.displayName === 'string' && project.displayName.trim().length > 0
        ? project.displayName
        : project.projectId,
    fullPath: fallbackPath,
    path:
      typeof project.path === 'string' && project.path.length > 0
        ? project.path
        : fallbackPath,
  };
};

/** Display names for the providers a session row can belong to. */
export const PROVIDER_LABELS: Record<LLMProvider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};
