import { CREDENTIAL_TYPES, DEFAULT_GITLAB_API_VERSION, PLATFORMS } from './constants.js';
import type {
  CreatePullRequestInput,
  GitPlatform,
  ParsedGitUrl,
  PullRequestResult,
} from './types.js';

/**
 * Extracts the host of a GitLab repository URL — the self-hosted host is what
 * both the credential helper scope and the REST API base are derived from.
 * Supports `ssh://git@host:port/path`, scp-like `git@host:path` and plain
 * `https://host/path`.
 */
function extractGitlabHost(url: string): { host: string; port: string | null } {
  const sshPortMatch = url.match(/^ssh:\/\/git@([^/:]+)(?::(\d+))?\//i);
  if (sshPortMatch) {
    return { host: sshPortMatch[1], port: sshPortMatch[2] ?? null };
  }

  const scpMatch = url.match(/^git@([^:/]+):/i);
  if (scpMatch) {
    return { host: scpMatch[1], port: null };
  }

  const httpsMatch = url.match(/^https?:\/\/([^/:]+)(?::(\d+))?/i);
  if (httpsMatch) {
    return { host: httpsMatch[1], port: httpsMatch[2] ?? null };
  }

  throw new Error('Invalid GitLab URL format');
}

/**
 * Parses a GitLab repository URL. The `owner` is the project path, which on
 * GitLab may be several segments deep (`group/subgroup/project`).
 */
function parseGitlabUrl(url: string): ParsedGitUrl {
  const { host, port } = extractGitlabHost(url);

  let protocol: string | null = null;
  let path: string;
  const sshMatch = url.match(/^ssh:\/\/git@[^/:]+(?::\d+)?\/(.+)$/i);
  if (sshMatch) {
    protocol = 'ssh:';
    path = sshMatch[1];
  } else if (/^git@/i.test(url)) {
    protocol = 'ssh';
    path = url.replace(/^git@[^:/]+:/i, '');
  } else {
    const httpsMatch = url.match(/^https?:\/\/[^/:]+(?::\d+)?\/(.+)$/i);
    if (!httpsMatch) {
      throw new Error('Invalid GitLab URL format');
    }
    protocol = 'https:';
    path = httpsMatch[1];
  }

  const pathParts = path.replace(/\/+$/, '').replace(/\.git$/, '').split('/');
  if (pathParts.length < 2) {
    throw new Error('Invalid GitLab URL format');
  }

  const repo = pathParts[pathParts.length - 1];
  const owner = pathParts.slice(0, -1).join('/');

  return { owner, repo, host, port, protocol };
}

function normalizeGitlabUrl(url: string): string {
  let normalized = url.replace(/\.git$/, '');

  if (normalized.startsWith('git@')) {
    normalized = normalized.replace(/^git@([^:]+):/i, 'https://$1/');
  } else {
    const sshMatch = normalized.match(/^ssh:\/\/git@([^/:]+)(?::(\d+))?\/(.+)$/i);
    if (sshMatch) {
      const port = sshMatch[2] ? `:${sshMatch[2]}` : '';
      normalized = `https://${sshMatch[1]}${port}/${sshMatch[3]}`;
    }
  }

  normalized = normalized.replace(/\/$/, '');
  return normalized.toLowerCase();
}

/**
 * Builds the clone environment with the same credential-helper mechanism the
 * GitHub platform uses, but scoped to the host the URL names — GitLab is
 * routinely self-hosted, so the host cannot be a constant. The username
 * GitLab expects for token auth is `oauth2`.
 */
function buildGitlabCloneEnvironment(token: string | null, repoUrl: string): NodeJS.ProcessEnv {
  if (!token) {
    return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  }

  const { host } = extractGitlabHost(repoUrl);

  return {
    ...process.env,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: `credential.https://${host}.helper`,
    GIT_CONFIG_VALUE_1: '!f() { echo username=oauth2; echo "password=$CLOUDCLI_GITLAB_TOKEN"; }; f',
    CLOUDCLI_GITLAB_TOKEN: token,
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * Creates a merge request through the GitLab REST API v4. The project is
 * addressed by its URL-encoded path (`group/subgroup%2Fproject`); the token
 * rides the `PRIVATE-TOKEN` header — never a URL, which GitLab would log.
 */
async function createGitlabMergeRequest(input: CreatePullRequestInput): Promise<PullRequestResult> {
  if (!input.token) {
    throw new Error('GitLab token required for Merge Request creation');
  }

  const { host } = extractGitlabHost(input.repoUrl);
  const projectPath = encodeURIComponent(`${input.owner}/${input.repo}`);
  const apiUrl = `https://${host}/api/${DEFAULT_GITLAB_API_VERSION}/projects/${projectPath}/merge_requests`;

  let response: Response;
  try {
    response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'PRIVATE-TOKEN': input.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source_branch: input.branchName,
        target_branch: input.baseBranch,
        title: input.title,
        description: input.body,
      }),
    });
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error('Failed to connect to GitLab API. Please check your network and ensure GitLab token is valid.');
    }
    throw error;
  }

  if (!response.ok) {
    const errorData = (await response.json().catch(() => ({ message: response.statusText }))) as {
      message?: string;
    };
    throw new Error(`Failed to create Merge Request: ${errorData.message || response.statusText}`);
  }

  const mrData = (await response.json()) as { iid: number; web_url: string };

  console.log(`✅ Created merge request !${mrData.iid}: ${mrData.web_url}`);

  return { number: mrData.iid, url: mrData.web_url };
}

export const gitlabPlatform: GitPlatform = {
  id: PLATFORMS.GITLAB,
  credentialType: CREDENTIAL_TYPES.GITLAB_TOKEN,
  label: 'GitLab',
  parseUrl: parseGitlabUrl,
  normalizeUrl: normalizeGitlabUrl,
  buildCloneEnvironment: buildGitlabCloneEnvironment,
  getBranchUrl: (owner, repo, branchName, repoUrl) =>
    `https://${extractGitlabHost(repoUrl).host}/${owner}/${repo}/-/tree/${branchName}`,
  createPullRequest: (input) => createGitlabMergeRequest(input),
};
