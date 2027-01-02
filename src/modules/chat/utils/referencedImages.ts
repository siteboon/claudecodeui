import type { ChatMessage } from '@/shared/types';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';

/** More than this in one reply is a directory listing, not something to look at. */
const MAXIMUM_REFERENCED_FILES = 24;

// `![alt](src)` is already drawn in place by MarkdownImage, and a web address is
// not a workspace file, so neither may turn into a thumbnail.
const EMBEDS_AND_URLS = /!\[[^\]]*\]\([^)]*\)|\b(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s)>\]`]+/gi;

// One path in running text. Full-width punctuation ends it too: Chinese and
// Japanese put no space after it. Glob characters stay in, so that a pattern is
// left out whole instead of its tail passing for a path.
const PATH_TOKEN = /[^\s"'`<>()[\]|,;=。，、；：！？（）「」『』【】《》]+/g;
const GLOB = /[*?{}]/;

// In order: a link target in angle brackets, a plain one (it may hold balanced
// parentheses), an inline code span, a bare path in the text.
const REFERENCE = new RegExp(
  String.raw`\]\(\s*(?:<([^>\n]+)>|((?:[^()\n]|\([^()\n]*\))+?))(?:\s+"[^"\n]*")?\s*\)|` + '`([^`\\n]+)`' + `|(${PATH_TOKEN.source})`,
  'g',
);

const IMAGE_FILE = /[^\\/]\.(?:png|apng|jpe?g|gif|webp|svg|avif|bmp)$/i;

// What the browser can play or show by itself, the formats the file viewer previews.
const MEDIA_FILE = /[^\\/]\.(?:(mp4|webm|ogv|mov|m4v)|(mp3|wav|m4a|aac|flac|opus|oga|ogg|weba)|pdf)$/i;

const decodeHref = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

// Drops a `:line` suffix and the punctuation that ends a sentence, not a path.
const cleanPath = (value: string): string => value.trim().replace(/[.:!?]+$/, '').replace(/:\d+(?::\d+)?$/, '');

// Emphasis around a path or around the sentence it starts or ends. A leading
// `*` before a slash is only emphasis when it is closed; otherwise it is a glob.
const stripEmphasis = (token: string): string => token
  .replace(/^\*+(.+?)\*+[.:!?]*$/, '$1')
  .replace(/^\*+(?=[^*\\/])|\*+[.:!?]*$/g, '');

/** A code span is one path, possibly with spaces in it, or a command naming several. */
const pathsInCodeSpan = (code: string): string[] => {
  // A relative path with spaces has its directory before the first one. With a
  // second directory it could be a program and its argument, so that is split.
  const isSinglePath = (/^(?:~|\.{1,2}|[a-z]:)?[\\/]/i.test(code) || /^[^\s\\/]+[\\/]\S*(?:\s+[^\s\\/]+)+$/.test(code))
    && !/\s(?:~|\.{1,2})?[\\/]|\s-/.test(code)
    && code.split(/\.[a-z]{3,4}\b/i).length === 2;
  return isSinglePath ? [code] : code.match(PATH_TOKEN) ?? [];
};

/**
 * The files of one sort a reply names, in the order it names them.
 *
 * A link counts whatever it points at; in running text and code a bare
 * `logo.png` is too often just a word, so those need a directory.
 */
function findReferencedFiles(content: string, wanted: RegExp): string[] {
  const found = new Set<string>();
  const text = content.replace(EMBEDS_AND_URLS, ' ');

  for (const [, bracketed, plain, code, bare] of text.matchAll(REFERENCE)) {
    const href = bracketed ?? plain;
    const candidates = href
      ? [cleanPath(decodeHref(href))]
      : (code ? pathsInCodeSpan(code) : [bare])
        .map((token) => cleanPath(stripEmphasis(token)))
        .filter((path) => /[\\/]/.test(path) && !GLOB.test(path));
    for (const path of candidates) {
      if (wanted.test(path)) {
        found.add(path.replace(/^file:\/\//, ''));
      }
    }
    if (found.size >= MAXIMUM_REFERENCED_FILES) {
      break;
    }
  }
  return [...found].slice(0, MAXIMUM_REFERENCED_FILES);
}

/** The image files a reply names. Used by ReferencedImages to show them under the message. */
export function findReferencedImages(content: string): string[] {
  return findReferencedFiles(content, IMAGE_FILE);
}

type MediaFile = { path: string; kind: 'video' | 'audio' | 'pdf' };

const toMediaFile = (path: string): MediaFile => {
  const match = MEDIA_FILE.exec(path);
  return { path, kind: match?.[1] ? 'video' : match?.[2] ? 'audio' : 'pdf' };
};

/** The videos, recordings and PDFs a reply names. Used by ReferencedMedia, like the images. */
export function findReferencedMedia(content: string): MediaFile[] {
  return findReferencedFiles(content, MEDIA_FILE).map(toMediaFile);
}

// Where Claude Code says it stored an image an MCP tool returned, a screenshot for one.
const STORED_TOOL_IMAGE = /\[Image: source: ([^\]\n]+)\]/g;

/**
 * The files one tool call opened, wrote or returned. The paths inside a shell
 * command are left out: most are inputs and globs, and a result worth seeing
 * is opened in a step of its own.
 */
function filesOfToolCall(message: ChatMessage): string[] {
  // Nothing to show before the call is through: the file may not be written yet.
  if (!message.toolResult || message.toolResult.isError) {
    return [];
  }
  const input = parseToolPayload(message.toolInput) as { file_path?: unknown; path?: unknown } | null;
  const opened = input?.file_path ?? input?.path;
  const stored = [...String(message.toolResult.content ?? '').matchAll(STORED_TOOL_IMAGE)].map(([, path]) => path.trim());
  return typeof opened === 'string' ? [opened, ...stored] : stored;
}

/** What the thinking and tool rows given show or name, each file once. Used by StepPreviews. */
export function findStepFiles(messages: ChatMessage[]): { images: string[]; media: MediaFile[] } {
  const images = new Set<string>();
  const media = new Map<string, MediaFile>();
  for (const message of messages) {
    const content = message.isThinking ? String(message.content ?? '') : '';
    const files = message.isToolUse ? filesOfToolCall(message) : [];
    for (const path of [...findReferencedImages(content), ...files.filter((file) => IMAGE_FILE.test(file))]) {
      images.add(path);
    }
    for (const file of [...findReferencedMedia(content), ...files.filter((path) => MEDIA_FILE.test(path)).map(toMediaFile)]) {
      media.set(file.path, file);
    }
  }
  return { images: [...images], media: [...media.values()] };
}
