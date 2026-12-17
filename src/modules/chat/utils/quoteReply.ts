import type { ChatMessage } from '@/shared/types';

/**
 * Quoting part of a reply back to the agent.
 *
 * A quote is plain markdown in the composer: a `>` blockquote ahead of whatever
 * the user types under it. Keeping it in the text, rather than as a separate
 * attachment, means it needs nothing from the draft store, the queue, steering
 * or any provider — they all carry it as the message it is — and the agent
 * reads it the way it reads any quoted passage.
 *
 * A quote taken into a new session also names where it came from, as a link to
 * the source session on its last line. That link is the only record of the
 * origin, so it has to travel in the message: nothing else survives a reload
 * or follows the user to another device.
 */

/** The longest session title an attribution line shows before it is elided. */
const MAX_SOURCE_TITLE_LENGTH = 60;

/** How long a jump to another session's message waits for that session to open. */
const PENDING_QUOTE_JUMP_TTL_MS = 60_000;

/** What an attribution line opens with, ahead of the link to the source session. */
const ATTRIBUTION_MARK = '—';

/** The session a quote was taken from, for the attribution line. */
type QuoteSource = {
  sessionId: string;
  /** The session's title; a generic label is used when it has none. */
  title: string;
};

/** The app route of the session a quote came from, used as the attribution link. */
const buildQuoteSourceHref = (sessionId: string): string => `/session/${encodeURIComponent(sessionId)}`;

/**
 * The session id a link points at when it is a quote's attribution link, or
 * null for any other link.
 */
export function parseQuoteSourceHref(href: string | undefined): string | null {
  const match = href?.match(/^\/session\/([^/?#]+)$/);
  if (!match) {
    return null;
  }
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/**
 * Whether a rendered paragraph is a quote's attribution line: the mark and the
 * link to the source session, and nothing else. A session link that sits in
 * running text is part of what was quoted, not where the quote came from.
 */
export function isQuoteAttribution(paragraphText: string, linkText: string): boolean {
  const toSingleSpaced = (text: string): string => text.replace(/\s+/g, ' ').trim();
  return toSingleSpaced(paragraphText) === toSingleSpaced(`${ATTRIBUTION_MARK} ${linkText}`);
}

/** A session title made safe to sit inside `[...]` on a single line. */
function toLinkText(title: string): string {
  const singleLine = title.replace(/\s+/g, ' ').trim();
  const elided = singleLine.length > MAX_SOURCE_TITLE_LENGTH
    ? `${singleLine.slice(0, MAX_SOURCE_TITLE_LENGTH - 1).trimEnd()}…`
    : singleLine;
  return elided.replace(/[\\[\]]/g, '\\$&');
}

/**
 * Turns selected transcript text into a markdown blockquote.
 *
 * `source` is given only when the quote is leaving its session: the last line
 * then links back to where it was said.
 */
export function buildQuoteBlock(selectedText: string, source?: QuoteSource): string {
  const lines = selectedText
    .replace(/\r\n?/g, '\n')
    .trim()
    .split('\n')
    .map((line) => line.trimEnd());

  const quoted: string[] = [];
  for (const line of lines) {
    // A selection across several blocks carries runs of blank lines; one is
    // enough to keep the paragraphs apart.
    if (!line && quoted[quoted.length - 1] === '>') {
      continue;
    }
    // A selected line that itself starts with `>` (a shell prompt, a diff)
    // is text, not a quote inside this one: unescaped it would render as a
    // nested blockquote, cut off from the attribution under it.
    quoted.push(line ? `> ${line.replace(/^( {0,3})>/, '$1\\>')}` : '>');
  }

  if (source) {
    // Its own paragraph, so it can be told apart from the quoted text.
    quoted.push('>', `> ${ATTRIBUTION_MARK} [${toLinkText(source.title)}](${buildQuoteSourceHref(source.sessionId)})`);
  }

  return quoted.join('\n');
}

/**
 * Adds a quote to what is already in the composer, leaving the caret's line
 * free under it. Appended rather than prepended so several quotes, each
 * answered in turn, stay in the order they were made.
 */
export function appendQuoteToDraft(draft: string, quoteBlock: string): string {
  const existing = draft.trimEnd();
  return `${existing ? `${existing}\n\n` : ''}${quoteBlock}\n\n`;
}

/** A quote whose source is to be scrolled to, and when it was quoted. */
type QuoteJump = {
  quote: string;
  /**
   * The time of the turn carrying the quote. The source is looked for before
   * it first, so a later repeat of the same words is not mistaken for it.
   */
  quotedAt: ChatMessage['timestamp'];
};

// A jump to a quote's source in another session cannot scroll yet: that
// session has to be routed to and loaded first. The request waits here, keyed
// by the session it is for, and the transcript takes it when that session opens.
let pendingQuoteJump: (QuoteJump & { sessionId: string; requestedAt: number }) | null = null;

/** Asks for a quote's source to be scrolled to once `sessionId` is open. */
export function setPendingQuoteJump(sessionId: string, jump: QuoteJump): void {
  pendingQuoteJump = { ...jump, sessionId, requestedAt: Date.now() };
}

/**
 * Returns the quote to scroll to in the session that just opened, once. A
 * request left behind by a navigation that never arrived expires instead of
 * firing on some later visit to that session.
 */
export function takePendingQuoteJump(sessionId: string | null | undefined): QuoteJump | null {
  if (!pendingQuoteJump || pendingQuoteJump.sessionId !== sessionId) {
    return null;
  }
  const { quote, quotedAt, requestedAt } = pendingQuoteJump;
  pendingQuoteJump = null;
  return Date.now() - requestedAt <= PENDING_QUOTE_JUMP_TTL_MS ? { quote, quotedAt } : null;
}
