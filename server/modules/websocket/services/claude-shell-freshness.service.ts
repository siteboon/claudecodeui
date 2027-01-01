import fs from 'node:fs';
import path from 'node:path';

/** How much of a transcript's end is searched for its last turn. */
const TAIL_BYTES = 4 * 1024 * 1024;
/** A terminal that wrote something this recently is in use and is left alone. */
const QUIET_MS = 5_000;

type ShellFreshnessInput = {
  transcriptPath: string | null | undefined;
  providerSessionId: string;
  /** When the terminal's CLI was started (epoch ms). */
  startedAt: number;
  lastActivityAt: number;
  /** `~/.claude/sessions`, where every running CLI states whether it is busy. */
  sessionsDirectory: string;
  now?: number;
};

function readLastTurn(transcriptPath: string): { entrypoint?: string; timestamp?: string } | null {
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (!lines[index].includes('"timestamp"')) {
        continue;
      }
      try {
        const row = JSON.parse(lines[index]);
        if ((row.type === 'user' || row.type === 'assistant') && row.isSidechain !== true) {
          return row;
        }
      } catch {
        // The row the read started in, or one still being written.
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function hasBusyProcess(
  sessionsDirectory: string,
  providerSessionId: string,
  matches: (entrypoint: unknown) => boolean,
): boolean {
  return fs.readdirSync(sessionsDirectory)
    .filter((name) => name.endsWith('.json'))
    .some((name) => {
      try {
        const session = JSON.parse(fs.readFileSync(path.join(sessionsDirectory, name), 'utf8'));
        return session.sessionId === providerSessionId
          && matches(session.entrypoint)
          && session.status !== 'idle';
      } catch {
        return false;
      }
    });
}

const isTerminal = (entrypoint: unknown) => entrypoint === 'cli';

/**
 * Whether another process than the terminal works on the conversation, in a
 * turn or with background work, while the terminal itself is idle. What is
 * typed in the terminal then would split the conversation in two.
 */
export function isClaudeWorkingOutsideShell(sessionsDirectory: string, providerSessionId: string): boolean {
  try {
    return hasBusyProcess(sessionsDirectory, providerSessionId, (entrypoint) => !isTerminal(entrypoint))
      && !hasBusyProcess(sessionsDirectory, providerSessionId, isTerminal);
  } catch {
    return false;
  }
}

/**
 * Whether an open terminal shows an older state of a Claude conversation.
 *
 * A CLI loads the conversation once, when it starts. Turns the Chat tab runs
 * afterwards are added to the same transcript by another process, and the
 * terminal never learns of them: it shows an old conversation, and a message
 * typed there would continue from the old point. Reopening such a terminal
 * should start it afresh. One that is working, or cannot be read, is kept.
 */
export function isClaudeShellBehind(input: ShellFreshnessInput): boolean {
  const { transcriptPath, providerSessionId, startedAt, lastActivityAt, sessionsDirectory, now = Date.now() } = input;
  if (!transcriptPath || now - lastActivityAt < QUIET_MS) {
    return false;
  }
  try {
    const lastTurn = readLastTurn(transcriptPath);
    return Boolean(lastTurn)
      && lastTurn!.entrypoint !== undefined
      && lastTurn!.entrypoint !== 'cli'
      && Date.parse(lastTurn!.timestamp ?? '') > startedAt
      && !hasBusyProcess(sessionsDirectory, providerSessionId, isTerminal);
  } catch {
    return false;
  }
}
