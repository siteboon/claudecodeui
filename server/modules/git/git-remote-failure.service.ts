/** A remote's refusal of a fetch, pull or push, as the Source Control panel shows it. */
type RemoteCredentialFailure = {
  /** The headline: what went wrong. */
  title: string;
  /** What the user can do about it, followed by the remote's own explanation when it gave one. */
  details: string;
};

/** The longest quote of the remote's own explanation the details carry. */
const REMOTE_MESSAGE_LIMIT = 300;

/**
 * Checked in order against git's output; the first match wins. The patterns
 * are what git prints against GitHub and against Forgejo 17:
 *   - no credential at all: `fatal: could not read Username for '<origin>':
 *     terminal prompts disabled`
 *   - a credential the host does not accept: `fatal: Authentication failed
 *     for '<url>'` (Forgejo adds `remote: Credentials are incorrect or have
 *     expired`, GitHub `remote: Invalid username or token`)
 *   - a valid credential without the access the command needs, such as a
 *     read-only token on a push: `The requested URL returned error: 403`
 *     (Forgejo adds `remote: Forbidden`, GitHub `remote: Permission to
 *     <repository> denied to <account>`)
 */
const REMOTE_CREDENTIAL_FAILURES: Array<{ pattern: RegExp; failure: RemoteCredentialFailure }> = [
  {
    pattern: /could not read Username/i,
    failure: {
      title: 'Authentication failed',
      details: 'The remote asked for credentials and none were available. For a Forgejo repository, add a token '
        + 'for its instance in Settings > API & Tokens; otherwise configure a git credential helper or use an SSH remote.',
    },
  },
  {
    pattern: /Authentication failed for/i,
    failure: {
      title: 'Authentication failed',
      details: 'The remote rejected the credentials (wrong, expired or revoked). For a Forgejo repository, replace '
        + 'the token stored for its instance in Settings > API & Tokens; otherwise update your git credential helper.',
    },
  },
  {
    pattern: /returned error: 403\b/i,
    failure: {
      title: 'Permission denied',
      details: 'The remote refused the request (403): the credentials are valid but do not allow it. Check that the '
        + 'account has access to this repository; a Forgejo token also needs the write:repository scope to push.',
    },
  },
];

/**
 * The remote's own words: the text of every `remote:` line in git's output,
 * which names what the host objected to (on GitHub, also the account it
 * refused). Empty when the remote said nothing, as when no credential was sent.
 */
function quoteRemoteMessage(gitError: string): string {
  const remoteLines = [...gitError.matchAll(/remote:[ \t]*([^\r\n]+)/gi)]
    .map((match) => match[1].trim())
    .filter(Boolean);
  if (remoteLines.length === 0) {
    return '';
  }
  return ` The remote said: ${remoteLines.join(' ').slice(0, REMOTE_MESSAGE_LIMIT)}`;
}

/**
 * Explains a fetch, pull or push the remote refused over credentials, or
 * returns null when git's output (`getGitErrorDetails`) says something else.
 *
 * Git itself knows nothing about the tokens stored in Settings, so its own
 * message cannot say where a Forgejo token is added or replaced. The advice
 * is followed by what the remote said, which it never replaces.
 *
 * Used by the Git routes for the Source Control fetch, pull, push and publish
 * failures.
 */
export function describeRemoteCredentialFailure(gitError: string): RemoteCredentialFailure | null {
  const failure = REMOTE_CREDENTIAL_FAILURES.find(({ pattern }) => pattern.test(gitError))?.failure;
  if (!failure) {
    return null;
  }
  return { title: failure.title, details: `${failure.details}${quoteRemoteMessage(gitError)}` };
}
