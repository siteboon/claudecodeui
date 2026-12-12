import type { GitPlatformId } from '@/shared/types';

const SSH_PREFIXES = ['git@', 'ssh://'];
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:\\?$/;

export const isSshGitUrl = (url: string): boolean => {
  const trimmedUrl = url.trim();
  return SSH_PREFIXES.some((prefix) => trimmedUrl.startsWith(prefix));
};

/**
 * The git hosting platform of a clone URL, decided by its host alone:
 * `github.com` is GitHub, any host containing "gitlab" (gitlab.com or a
 * self-hosted one) is GitLab, and everything else keeps the historic
 * everything-is-GitHub reading. Mirrors the server's detection, so the
 * platform the wizard shows is the one the backend clones against.
 */
export const detectGitPlatform = (url: string): GitPlatformId => {
  const trimmedUrl = url.trim();
  if (!trimmedUrl) {
    return 'github';
  }

  let host: string | null = null;
  try {
    host = new URL(trimmedUrl).hostname || null;
  } catch {
    const sshMatch = trimmedUrl.match(/^ssh:\/\/git@([^/:]+)/i);
    if (sshMatch) {
      host = sshMatch[1];
    } else {
      const scpMatch = trimmedUrl.match(/^git@([^:/]+):/i);
      if (scpMatch) {
        host = scpMatch[1];
      }
    }
  }

  if (host) {
    const lowerHost = host.toLowerCase();
    if (lowerHost === 'github.com') {
      return 'github';
    }
    if (lowerHost.includes('gitlab')) {
      return 'gitlab';
    }
  }

  return 'github';
};

export const shouldShowGithubAuthentication = (githubUrl: string): boolean =>
  githubUrl.trim().length > 0 && !isSshGitUrl(githubUrl);

export const isCloneWorkflow = (githubUrl: string): boolean =>
  githubUrl.trim().length > 0;

export const getSuggestionRootPath = (inputPath: string): string => {
  const trimmedPath = inputPath.trim();
  const lastSeparatorIndex = Math.max(trimmedPath.lastIndexOf('/'), trimmedPath.lastIndexOf('\\'));
  if (lastSeparatorIndex === 2 && /^[A-Za-z]:/.test(trimmedPath)) {
    return `${trimmedPath.slice(0, 2)}\\`;
  }

  return lastSeparatorIndex > 0 ? trimmedPath.slice(0, lastSeparatorIndex) : '~';
};

// Handles root edge cases for Unix-like and Windows paths.
export const getParentPath = (currentPath: string): string | null => {
  if (currentPath === '~' || currentPath === '/' || WINDOWS_DRIVE_PATTERN.test(currentPath)) {
    return null;
  }

  const lastSeparatorIndex = Math.max(currentPath.lastIndexOf('/'), currentPath.lastIndexOf('\\'));
  if (lastSeparatorIndex <= 0) {
    return '/';
  }

  if (lastSeparatorIndex === 2 && /^[A-Za-z]:/.test(currentPath)) {
    return `${currentPath.slice(0, 2)}\\`;
  }

  return currentPath.slice(0, lastSeparatorIndex);
};

export const joinFolderPath = (basePath: string, folderName: string): string => {
  const normalizedBasePath = basePath.trim().replace(/[\\/]+$/, '');
  const separator =
    normalizedBasePath.includes('\\') && !normalizedBasePath.includes('/') ? '\\' : '/';
  return `${normalizedBasePath}${separator}${folderName.trim()}`;
};
