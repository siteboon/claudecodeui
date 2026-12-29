/** Git hosting platforms the clone and PR workflows understand. */
export const PLATFORMS = {
  GITHUB: 'github',
  GITLAB: 'gitlab',
} as const;

/** Credential types under which platform tokens are stored in `user_credentials`. */
export const CREDENTIAL_TYPES = {
  GITHUB_TOKEN: 'github_token',
  GITLAB_TOKEN: 'gitlab_token',
} as const;

/**
 * GitLab REST API version this integration targets. v3 died years ago; only
 * v4 is spoken.
 */
export const DEFAULT_GITLAB_API_VERSION = 'v4';
