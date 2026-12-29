import { PLATFORMS } from './constants.js';
import { githubPlatform } from './github-platform.js';
import { gitlabPlatform } from './gitlab-platform.js';
import type { GitPlatform, GitPlatformId } from './types.js';

const platformsById: Record<GitPlatformId, GitPlatform> = {
  github: githubPlatform,
  gitlab: gitlabPlatform,
};

/**
 * Extracts the host of any git repository URL, so platform detection can key
 * on the host alone. Handles `https://host/...`, `ssh://git@host:port/...`
 * and scp-like `git@host:path`; returns null when nothing looks like a host.
 */
function extractGitHost(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    // scp-like and other non-URL forms.
  }

  const sshPortMatch = url.match(/^ssh:\/\/git@([^/:]+)/i);
  if (sshPortMatch) {
    return sshPortMatch[1];
  }

  const scpMatch = url.match(/^git@([^:/]+):/i);
  if (scpMatch) {
    return scpMatch[1];
  }

  return null;
}

/**
 * Detects the platform of a repository URL by its host. `github.com` is
 * GitHub; any host containing `gitlab` (gitlab.com or a self-hosted one) is
 * GitLab. Everything else — an unknown host, an unparsable string — defaults
 * to GitHub, which is what the app treated every URL as before GitLab
 * existed here. A caller that knows better can override with an explicit
 * `platform` field.
 */
export function detectGitPlatform(url: string): GitPlatformId {
  if (!url) {
    return PLATFORMS.GITHUB;
  }

  const host = extractGitHost(url.toLowerCase());
  if (host) {
    if (host === 'github.com') {
      return PLATFORMS.GITHUB;
    }
    if (host.includes('gitlab')) {
      return PLATFORMS.GITLAB;
    }
  }

  return PLATFORMS.GITHUB;
}

/** Returns the platform implementation for a known platform id. */
export function createGitPlatform(platformId: GitPlatformId): GitPlatform {
  return platformsById[platformId];
}
