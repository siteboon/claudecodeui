import { getRepositoryWebUrl } from '@/modules/forges/repository-url.service.js';
import type { GitForge, ParsedRepositoryUrl } from '@/shared/types.js';

/** How long one Forgejo API call may take. */
const FORGEJO_API_TIMEOUT_MS = 15000;

/** The longest explanation from Forgejo an error message carries. */
const FORGEJO_ERROR_DETAIL_LIMIT = 300;

/**
 * The shortest token that is removed from an explanation. Forgejo's own
 * tokens are 40 characters; anything shorter than this is a placeholder, and
 * replacing it would only cut ordinary words out of the message.
 */
const REDACTABLE_TOKEN_MIN_LENGTH = 8;

/** What every repository call needs: the instance, the repository on it, and the token to send. */
type ForgejoRepositoryTarget = {
  /** The instance URL from `resolveForgejoInstanceUrl`, e.g. `https://codeberg.org`. */
  instanceUrl: string;
  repository: ParsedRepositoryUrl;
  token: string;
};

type ForgejoPullRequestInput = ForgejoRepositoryTarget & {
  head: string;
  base: string;
  title: string;
  body: string;
};

/** `{instance}/api/v1/repos/{owner}/{repo}`, the base of every repository endpoint. */
function getRepositoryApiUrl(target: ForgejoRepositoryTarget): string {
  const { owner, repo } = target.repository;
  return `${target.instanceUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

/** Forgejo wants the word `token` before an access token in the Authorization header. */
function getForgejoRequestHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/json',
    Authorization: `token ${token}`,
  };
}

/**
 * Turns a failed Forgejo API response into an Error whose message carries
 * Forgejo's own explanation (`{"message": "..."}`) when it sent one.
 *
 * A 401 never relays that explanation: Forgejo answers an unknown token with
 * `access token does not exist [sha: <the token>]`, so a valid token stored
 * for the wrong instance would be written to the log and the API response.
 * Every other explanation is flattened to one line, capped, and has the token
 * removed in case an instance echoes it elsewhere.
 */
async function toForgejoApiError(response: Response, token: string): Promise<Error> {
  if (response.status === 401) {
    // The body is not read, so release it: an unread body keeps its connection open.
    await response.body?.cancel().catch(() => undefined);
    return new Error('Forgejo API error (401): the access token was rejected (invalid, expired or revoked)');
  }

  let detail = response.statusText;
  try {
    const payload = (await response.json()) as { message?: unknown };
    if (typeof payload?.message === 'string' && payload.message.trim()) {
      detail = payload.message;
    }
  } catch {
    // Not JSON: keep the status text.
  }

  const tokenIsRedactable = token.length >= REDACTABLE_TOKEN_MIN_LENGTH;
  const redactedDetail = (tokenIsRedactable ? detail.split(token).join('[redacted]') : detail)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, FORGEJO_ERROR_DETAIL_LIMIT);
  return new Error(`Forgejo API error (${response.status}): ${redactedDetail}`);
}

/**
 * The branch a Forgejo (or Gitea-compatible) repository opens pull requests
 * against by default, read from `GET /api/v1/repos/{owner}/{repo}` with an
 * access token that needs the `read:repository` scope (`write:repository`
 * includes it). Throws when the repository cannot be read.
 *
 * Used by the agent module to pick the base of the pull request it opens,
 * the Forgejo counterpart of its Octokit `repos.get` call.
 */
export async function getForgejoDefaultBranch(
  target: ForgejoRepositoryTarget,
  fetchImplementation: typeof fetch = fetch,
): Promise<string> {
  const response = await fetchImplementation(getRepositoryApiUrl(target), {
    headers: getForgejoRequestHeaders(target.token),
    signal: AbortSignal.timeout(FORGEJO_API_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw await toForgejoApiError(response, target.token);
  }

  const repository = (await response.json()) as { default_branch?: unknown };
  if (typeof repository?.default_branch !== 'string' || !repository.default_branch) {
    throw new Error('Forgejo API error: the repository did not report a default branch');
  }
  return repository.default_branch;
}

/**
 * Opens a pull request on a Forgejo (or Gitea-compatible) instance through
 * `POST /api/v1/repos/{owner}/{repo}/pulls`, authenticated with an access
 * token that needs the `write:repository` scope.
 *
 * Forgejo answers a missing repository, head branch and base branch with the
 * same `404: The target couldn't be found.`, so that error names all three.
 *
 * Used by the agent module, the Forgejo counterpart of its Octokit call.
 */
export async function createForgejoPullRequest(
  input: ForgejoPullRequestInput,
  fetchImplementation: typeof fetch = fetch,
): Promise<{ number: number; url: string }> {
  const response = await fetchImplementation(`${getRepositoryApiUrl(input)}/pulls`, {
    method: 'POST',
    headers: {
      ...getForgejoRequestHeaders(input.token),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      head: input.head,
      base: input.base,
      title: input.title,
      body: input.body,
    }),
    signal: AbortSignal.timeout(FORGEJO_API_TIMEOUT_MS),
  });

  if (!response.ok) {
    const apiError = await toForgejoApiError(response, input.token);
    if (response.status === 404) {
      throw new Error(
        `${apiError.message} Check that the repository exists, that the token can access it, `
        + `and that the branches "${input.head}" and "${input.base}" exist.`,
      );
    }
    throw apiError;
  }

  const pullRequest = (await response.json()) as { number: number; html_url: string };
  return { number: pullRequest.number, url: pullRequest.html_url };
}

/**
 * The web URL of a branch: GitHub's `/tree/<branch>` or Forgejo's
 * `/src/branch/<branch>`. Branch names keep their slashes; each segment is
 * percent-encoded.
 *
 * Used by the agent module to report the branch it pushed.
 */
export function getBranchWebUrl(
  forge: GitForge,
  repository: ParsedRepositoryUrl,
  branchName: string,
): string {
  const encodedBranch = branchName.split('/').map(encodeURIComponent).join('/');
  const routePrefix = forge === 'github' ? 'tree' : 'src/branch';
  return `${getRepositoryWebUrl(repository)}/${routePrefix}/${encodedBranch}`;
}
