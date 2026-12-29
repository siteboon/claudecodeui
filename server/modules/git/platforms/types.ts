import type { PLATFORMS } from './constants.js';

export type GitPlatformId = (typeof PLATFORMS)[keyof typeof PLATFORMS];

/** The parts of a repository URL the PR and clone workflows need. */
export type ParsedGitUrl = {
  /** Project path above the repository name; may itself contain slashes (GitLab groups). */
  owner: string;
  repo: string;
  host: string;
  port: string | null;
  /** The URL scheme of the input (`https:`, `ssh:`) or null when it was scp-like. */
  protocol: string | null;
};

export type CreatePullRequestInput = {
  /** The repository URL the request originated from; a platform derives its API host from it. */
  repoUrl: string;
  owner: string;
  repo: string;
  branchName: string;
  title: string;
  body: string;
  baseBranch: string;
  /** Platform token. Kept out of URLs and argv; a platform puts it in headers or env only. */
  token: string | null;
};

export type PullRequestResult = {
  /** GitHub PR number or GitLab merge-request iid. */
  number: number;
  url: string;
};

export type OctokitLike = {
  pulls: {
    create(input: {
      owner: string;
      repo: string;
      title: string;
      head: string;
      base: string;
      body: string;
    }): Promise<{ data: { number: number; html_url: string } }>;
  };
};

/**
 * What each git hosting platform contributes. Deliberately without a
 * `cloneRepo`: the two callers that clone own their own process management,
 * progress streaming and cleanup, so they take the environment a platform
 * builds and run git themselves.
 */
export type GitPlatform = {
  id: GitPlatformId;
  /** `user_credentials.credential_type` value under which this platform's tokens are stored. */
  credentialType: string;
  /** Human name used in user-facing error messages. */
  label: string;
  parseUrl(url: string): ParsedGitUrl;
  normalizeUrl(url: string): string;
  /**
   * Builds the environment a `git clone` runs in. The token travels in the
   * environment alone — never in the clone URL (which git echoes on stderr,
   * argv and the clone's `.git/config`).
   */
  buildCloneEnvironment(token: string | null, repoUrl: string): NodeJS.ProcessEnv;
  /** Web URL of a branch on the platform; `repoUrl` supplies the (self-hosted) host. */
  getBranchUrl(owner: string, repo: string, branchName: string, repoUrl: string): string;
  createPullRequest(
    input: CreatePullRequestInput,
    options: { octokit?: OctokitLike },
  ): Promise<PullRequestResult>;
};
