/** What is remembered about asking for a star, shared by every device that uses this install. */
type StarPromptState = {
  /** How many times the prompt was handed to a browser. */
  asks: number;
  /** When it was last handed out, as an ISO timestamp; null before the first ask. */
  lastAskedAt: string | null;
  /** Set once the user starred or opened the repository. Nothing is asked after that. */
  finished: boolean;
};

/**
 * How the prompt can be answered: `gh` stars with one click as the account the
 * GitHub CLI is signed in to on this server, `web` opens the repository.
 */
type StarPrompt = { mode: 'gh'; account: string } | { mode: 'web' };

type StarPromptDependencies = {
  /** Hosted instances only link to the repository: a GitHub login there may be someone else's. */
  isPlatform: boolean;
  /** Conversations started in CloudCLI, optionally only those started after `since`. */
  countStartedConversations(since?: string): number;
  readState(): string | null;
  writeState(value: string): void;
  /**
   * Runs the GitHub CLI and resolves with its output. Rejects when it is not
   * installed, exits with an error or takes too long; `stderr` on the error
   * then holds what it printed.
   */
  runGh(args: string[]): Promise<{ stdout: string }>;
  now(): Date;
  logWarn(message: string): void;
};

/** Enough use to judge whether CloudCLI is worth a star. */
const CONVERSATIONS_BEFORE_FIRST_ASK = 10;
/** The second ask waits for this much more use and for DAYS_BEFORE_SECOND_ASK. */
const CONVERSATIONS_BEFORE_SECOND_ASK = 20;
const DAYS_BEFORE_SECOND_ASK = 14;
/** Closing or ignoring the prompt uses up an ask, so this also ends it for good. */
const MAX_ASKS = 2;

const STARRED_ENDPOINT = 'user/starred/siteboon/claudecodeui';
/** `--hostname` keeps a login to a GitHub Enterprise server from being asked instead. */
const GH_API = ['api', '--hostname', 'github.com'];

const NEVER_ASKED: StarPromptState = { asks: 0, lastAskedAt: null, finished: false };

/**
 * Creates the workflow behind the "star CloudCLI" prompt: whether it is due,
 * how it can be answered, and starring on the user's behalf after a click.
 */
export function createStarPromptService(dependencies: StarPromptDependencies) {
  // Two browsers showing the same conversation ask at the same moment. Only the
  // first may get the prompt, and the GitHub check in between takes a while.
  let isDeciding = false;

  const readState = (): StarPromptState => {
    const raw = dependencies.readState();
    if (!raw) {
      return NEVER_ASKED;
    }
    try {
      const stored = JSON.parse(raw) as Partial<StarPromptState>;
      return {
        asks: Number(stored.asks) || 0,
        lastAskedAt: typeof stored.lastAskedAt === 'string' ? stored.lastAskedAt : null,
        finished: stored.finished === true,
      };
    } catch {
      // Unreadable means it was asked at some point. Staying quiet beats asking again.
      return { ...NEVER_ASKED, finished: true };
    }
  };

  const finish = (): void => {
    dependencies.writeState(JSON.stringify({ ...readState(), finished: true }));
  };

  const isDue = ({ asks, lastAskedAt, finished }: StarPromptState): boolean => {
    if (finished || asks >= MAX_ASKS) {
      return false;
    }
    if (!lastAskedAt) {
      return dependencies.countStartedConversations() >= CONVERSATIONS_BEFORE_FIRST_ASK;
    }
    const daysSince = (dependencies.now().getTime() - Date.parse(lastAskedAt)) / 86_400_000;
    return daysSince >= DAYS_BEFORE_SECOND_ASK
      && dependencies.countStartedConversations(lastAskedAt) >= CONVERSATIONS_BEFORE_SECOND_ASK;
  };

  /** Whether the signed-in account starred the repository; null when that cannot be told. */
  const hasStarred = async (): Promise<boolean | null> => {
    try {
      await dependencies.runGh([...GH_API, STARRED_ENDPOINT]);
      return true;
    } catch (error) {
      // GitHub answers 404 for "not starred". No gh, no login and no network all
      // fail as well, and none of them says anything about the star.
      const stderr = (error as { stderr?: unknown } | null)?.stderr;
      return String(stderr ?? '').includes('HTTP 404') ? false : null;
    }
  };

  const readAccount = async (): Promise<string | null> => {
    try {
      const { stdout } = await dependencies.runGh([...GH_API, 'user', '--jq', '.login']);
      return stdout.trim() || null;
    } catch {
      return null;
    }
  };

  return {
    /**
     * Hands out the prompt when it is due, and counts that as one ask. Null
     * when there is nothing to show. GitHub is contacted only once it is due,
     * and someone who already starred is never asked, except on a hosted
     * instance, which cannot tell.
     */
    async claimPrompt(): Promise<StarPrompt | null> {
      if (isDeciding || !isDue(readState())) {
        return null;
      }

      isDeciding = true;
      try {
        const starred = dependencies.isPlatform ? null : await hasStarred();
        if (starred) {
          finish();
          return null;
        }

        // One click must say whose account it uses, so without a name there is no one click.
        const account = starred === false ? await readAccount() : null;

        // Read again: the repository may have been opened during the checks.
        const state = readState();
        if (state.finished) {
          return null;
        }
        dependencies.writeState(JSON.stringify({
          ...state,
          asks: state.asks + 1,
          lastAskedAt: dependencies.now().toISOString(),
        }));
        return account ? { mode: 'gh', account } : { mode: 'web' };
      } finally {
        isDeciding = false;
      }
    },

    /** Stars the repository after the user's click. `starred: false` means GitHub did not accept it. */
    async star(): Promise<{ starred: boolean }> {
      if (dependencies.isPlatform) {
        return { starred: false };
      }
      try {
        await dependencies.runGh([...GH_API, '--method', 'PUT', STARRED_ENDPOINT]);
      } catch (error) {
        const { stderr, message } = error as { stderr?: string; message?: string };
        dependencies.logWarn(`[StarPrompt] Could not star the repository: ${stderr?.trim() || message}`);
        return { starred: false };
      }
      finish();
      return { starred: true };
    },

    /** Records that the user opened the repository from any of the app's star links. */
    recordRepositoryOpened(): void {
      finish();
    },
  };
}
