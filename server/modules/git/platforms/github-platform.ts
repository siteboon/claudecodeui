import { CREDENTIAL_TYPES, PLATFORMS } from './constants.js';
import type {
  CreatePullRequestInput,
  GitPlatform,
  ParsedGitUrl,
  PullRequestResult,
} from './types.js';

/**
 * The only origin the credential helper answers for. The token is a GitHub
 * token; a helper that answered every challenge would hand it to whatever
 * host the clone URL names — and over plain http, in the clear.
 */
const GITHUB_TOKEN_CREDENTIAL_SCOPE = 'credential.https://github.com.helper';

/**
 * Builds the environment the clone runs in. The token never goes into the
 * clone URL: git echoes that URL on stderr (which is the SSE progress stream),
 * it sits in the process argv (readable through /proc) and it is written to the
 * cloned repo's `.git/config` as the remote. Instead env-only config points git
 * at a credential helper that reads the token from its own environment, so no
 * channel git exposes carries it. The empty first helper entry clears any
 * helper configured on the machine so a credential stored there cannot shadow
 * the one the user selected; the helper itself is scoped to github.com over
 * https, so a clone from any other host gets no credential at all.
 */
function buildGitCloneEnvironment(githubToken: string | null): NodeJS.ProcessEnv {
  if (!githubToken) {
    return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  }

  return {
    ...process.env,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: GITHUB_TOKEN_CREDENTIAL_SCOPE,
    GIT_CONFIG_VALUE_1: '!f() { echo username=x-access-token; echo "password=$CLOUDCLI_GITHUB_TOKEN"; }; f',
    CLOUDCLI_GITHUB_TOKEN: githubToken,
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * Parses a GitHub repository URL. Accepts `https://github.com/owner/repo` and
 * scp-like `git@github.com:owner/repo`, with an optional `.git` suffix.
 */
function parseGitHubUrl(url: string): ParsedGitUrl {
  const httpsMatch = url.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) {
    return { owner: httpsMatch[1], repo: httpsMatch[2], host: 'github.com', port: null, protocol: 'https:' };
  }

  const sshMatch = url.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2], host: 'github.com', port: null, protocol: 'ssh' };
  }

  throw new Error('Invalid GitHub URL format');
}

function normalizeGitHubUrl(url: string): string {
  let normalized = url.replace(/\.git$/, '');
  normalized = normalized.replace(/^git@github\.com:/i, 'https://github.com/');
  normalized = normalized.replace(/\/$/, '');
  return normalized.toLowerCase();
}

async function createGitHubPullRequest(
  input: CreatePullRequestInput,
  options: { octokit?: import('./types.js').OctokitLike },
): Promise<PullRequestResult> {
  if (!options.octokit) {
    throw new Error('A GitHub API client is required to create a pull request');
  }

  const { data: pr } = await options.octokit.pulls.create({
    owner: input.owner,
    repo: input.repo,
    title: input.title,
    head: input.branchName,
    base: input.baseBranch,
    body: input.body,
  });

  console.log(`✅ Created pull request #${pr.number}: ${pr.html_url}`);

  return { number: pr.number, url: pr.html_url };
}

export const githubPlatform: GitPlatform = {
  id: PLATFORMS.GITHUB,
  credentialType: CREDENTIAL_TYPES.GITHUB_TOKEN,
  label: 'GitHub',
  parseUrl: parseGitHubUrl,
  normalizeUrl: normalizeGitHubUrl,
  buildCloneEnvironment: (token) => buildGitCloneEnvironment(token),
  getBranchUrl: (owner, repo, branchName) => `https://github.com/${owner}/${repo}/tree/${branchName}`,
  createPullRequest: createGitHubPullRequest,
};
