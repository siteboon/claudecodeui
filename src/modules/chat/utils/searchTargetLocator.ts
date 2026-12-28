import type { ChatMessage } from '@/shared/types';

/**
 * Locates the message a sidebar search result points at, against the loaded
 * transcript rather than the rendered DOM.
 *
 * The jump used to render the entire transcript and then scan `.chat-message`
 * textContent for the snippet, retrying fifteen times before giving up
 * silently. Resolving the index from the data first means the caller can size
 * the render window so the target is guaranteed to be on screen, and a miss is
 * knowable instead of being papered over by the nearest-timestamp fallback.
 */

/** Shorter fragments match too many messages to identify one. */
const MIN_SNIPPET_LENGTH = 10;

/** The sidebar sends an elided fragment; only the leading part is reliable. */
const MAX_SNIPPET_LENGTH = 80;

/**
 * A quote shorter than this, once reduced to its letters and digits, is too
 * little to split into pieces: it matches whole or not at all.
 */
const MIN_QUOTE_FRAGMENT_LENGTH = 8;

/** The size of the pieces a quote is cut into when it does not match whole. */
const QUOTE_FRAGMENT_LENGTH = 24;

/** The share of a quote's text that must be found in a message for a partial match to count. */
const MIN_QUOTE_FRAGMENT_COVERAGE = 0.3;

/**
 * A markdown link or image: `[label](destination)`, `![alt](destination)`. The
 * destination may hold one level of parentheses and be followed by a title.
 */
const MARKDOWN_LINK_PATTERN = /(!?)\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)/g;

export type SearchTarget = {
  snippet?: string;
  timestamp?: string;
  /**
   * Text the user quoted from an earlier reply, as it was rendered. When set
   * it is the whole target: the message it was said in is found by
   * `findQuoteSource`, and `snippet` and `timestamp` are not consulted.
   */
  quote?: string;
  /** The time of the turn carrying the quote; its source is looked for before that turn first. */
  quotedAt?: ChatMessage['timestamp'];
};

/** Every field of a message that ends up as rendered text. */
function getSearchableText(message: ChatMessage): string {
  const parts = [message.displayText, message.content];

  if (typeof message.toolInput === 'string') {
    parts.push(message.toolInput);
  }
  const toolResultContent = message.toolResult?.content;
  if (typeof toolResultContent === 'string') {
    parts.push(toolResultContent);
  }

  return parts.filter(Boolean).join('\n').toLowerCase();
}

function normalizeSearchSnippet(snippet: string): string {
  return snippet
    .replace(/^\.{3}/, '')
    .replace(/\.{3}$/, '')
    .trim()
    .slice(0, MAX_SNIPPET_LENGTH)
    .toLowerCase()
    .trim();
}

/**
 * Reduces text to its letters and digits, so a quote can be compared with the
 * message it was selected from.
 *
 * The quote is what the browser rendered; the message is the markdown source.
 * They differ in what markdown spends on formatting — emphasis markers, list
 * bullets, backticks, line breaks, the spacing around them — so dropping all
 * of it leaves two strings that can be compared directly. Link addresses are
 * the exception, being letters themselves; `toQuoteHaystacks` deals with those.
 */
const toQuoteMatchText = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * The texts a quote is looked for in, for one message: its source as written
 * and, when it has links, its source as it reads on screen — each link reduced
 * to its label, each image to nothing. A selection that runs across a link
 * holds the label but not the address, so it only matches the second; one
 * taken from a code block that shows a link's markdown only matches the first.
 */
function toQuoteHaystacks(message: ChatMessage): string[] {
  const source = getSearchableText(message);
  const haystacks = [toQuoteMatchText(source)];
  const asRendered = source.replace(MARKDOWN_LINK_PATTERN, (_link, imageMark: string, label: string) => (
    imageMark ? '' : label
  ));
  if (asRendered !== source) {
    haystacks.push(toQuoteMatchText(asRendered));
  }
  return haystacks;
}

/**
 * The pieces a quote is looked for by when it does not appear whole: each line
 * of it, cut into fixed-size runs. A selection that ran over two messages, or
 * over something the source writes differently from the screen, still shares
 * most of these with the message it started in.
 */
function toQuoteFragments(quote: string): string[] {
  const fragments: string[] = [];
  for (const line of quote.split('\n')) {
    const text = toQuoteMatchText(line);
    for (let start = 0; start < text.length; start += QUOTE_FRAGMENT_LENGTH) {
      const fragment = text.slice(start, start + QUOTE_FRAGMENT_LENGTH);
      if (fragment.length >= MIN_QUOTE_FRAGMENT_LENGTH) {
        fragments.push(fragment);
      }
    }
  }
  return fragments;
}

/** Where a quote's source was found, and how sure the match is. */
type QuoteSourceMatch = {
  index: number;
  /**
   * True when the message says the whole quote and was said before the turn
   * quoting it. Anything less — only pieces of the quote, or a message from
   * after it was quoted — is the best that these messages offer, and a better
   * one may exist in history that was not among them.
   */
  isCertain: boolean;
};

/**
 * Finds the message a quote was taken from, or null when nothing in
 * `messages` says it.
 *
 * The user's own turns are never the source: a quote lives in one as `>` lines,
 * so every turn that quotes a passage would otherwise match it. Among the
 * rest, the nearest one before the quoting turn wins, since that is the reply
 * the user was reading when they selected it; a later repeat of the same
 * words is only used when nothing earlier has them.
 */
function findQuoteSource(
  messages: ChatMessage[],
  quote: string,
  quotedAt?: ChatMessage['timestamp'],
): QuoteSourceMatch | null {
  const needle = toQuoteMatchText(quote);
  if (!needle) {
    return null;
  }

  const quotedAtTime = quotedAt === undefined ? NaN : new Date(quotedAt).getTime();
  const isBeforeQuote = (message: ChatMessage): boolean => {
    if (!Number.isFinite(quotedAtTime)) {
      return true;
    }
    const messageTime = new Date(message.timestamp).getTime();
    return !Number.isFinite(messageTime) || messageTime <= quotedAtTime;
  };

  // Nearest first: back from the quoting turn, then forward from it.
  const candidates: number[] = [];
  const laterCandidates: number[] = [];
  for (const [index, message] of messages.entries()) {
    if (message.type === 'user') {
      continue;
    }
    if (isBeforeQuote(message)) {
      candidates.unshift(index);
    } else {
      laterCandidates.push(index);
    }
  }
  const earlierCount = candidates.length;
  candidates.push(...laterCandidates);

  const haystacksByIndex = new Map<number, string[]>();
  for (const [position, index] of candidates.entries()) {
    const haystacks = toQuoteHaystacks(messages[index]);
    if (haystacks.some((haystack) => haystack.includes(needle))) {
      return { index, isCertain: position < earlierCount };
    }
    haystacksByIndex.set(index, haystacks);
  }

  const fragments = toQuoteFragments(quote);
  if (fragments.length === 0) {
    return null;
  }
  const fragmentsLength = fragments.reduce((total, fragment) => total + fragment.length, 0);

  let bestIndex = -1;
  let bestMatchedLength = 0;
  for (const index of candidates) {
    const haystacks = haystacksByIndex.get(index) ?? [];
    let matchedLength = 0;
    for (const fragment of fragments) {
      if (haystacks.some((haystack) => haystack.includes(fragment))) {
        matchedLength += fragment.length;
      }
    }
    // Strictly greater, so of two equal matches the nearer one is kept.
    if (matchedLength > bestMatchedLength) {
      bestMatchedLength = matchedLength;
      bestIndex = index;
    }
  }

  return bestMatchedLength >= fragmentsLength * MIN_QUOTE_FRAGMENT_COVERAGE
    ? { index: bestIndex, isCertain: false }
    : null;
}

/**
 * Whether `messages` certainly hold the reply `target`'s quote was taken from:
 * one that says all of it and came before the turn quoting it. Used to decide
 * whether the loaded page is enough to jump within; a looser match there does
 * not rule out the real source further back, so it answers false and the
 * caller loads the rest before settling.
 */
export function hasCertainQuoteSource(messages: ChatMessage[], target: SearchTarget): boolean {
  return target.quote !== undefined
    && findQuoteSource(messages, target.quote, target.quotedAt)?.isCertain === true;
}

/**
 * Returns the index of the best match, or -1 when the target is not in the
 * loaded transcript. The snippet is authoritative; the timestamp only breaks a
 * tie when no snippet matched, mirroring what the previous DOM scan did.
 */
export function findSearchTargetIndex(
  messages: ChatMessage[],
  target: SearchTarget,
): number {
  if (target.quote !== undefined) {
    return findQuoteSource(messages, target.quote, target.quotedAt)?.index ?? -1;
  }

  if (target.snippet) {
    const phrase = normalizeSearchSnippet(target.snippet);
    if (phrase.length >= MIN_SNIPPET_LENGTH) {
      const matchIndex = messages.findIndex((message) =>
        getSearchableText(message).includes(phrase),
      );
      if (matchIndex >= 0) {
        return matchIndex;
      }
    }
  }

  if (target.timestamp) {
    const targetTime = new Date(target.timestamp).getTime();
    if (Number.isFinite(targetTime)) {
      let closestIndex = -1;
      let closestDistance = Infinity;

      for (const [index, message] of messages.entries()) {
        const messageTime = new Date(message.timestamp).getTime();
        if (!Number.isFinite(messageTime)) {
          continue;
        }

        const distance = Math.abs(messageTime - targetTime);
        if (distance < closestDistance) {
          closestDistance = distance;
          closestIndex = index;
        }
      }

      return closestIndex;
    }
  }

  return -1;
}

/**
 * How many trailing messages must be rendered for `targetIndex` to be on screen.
 *
 * `visibleMessages` is a tail slice, so covering an old hit means rendering
 * everything after it. Exported for the caller and pinned by tests because an
 * off-by-one here scrolls to the wrong row or to nothing at all.
 */
export function resolveSearchWindowSize(
  messageCount: number,
  targetIndex: number,
  trailingContext: number,
): number {
  return messageCount - targetIndex + trailingContext;
}
