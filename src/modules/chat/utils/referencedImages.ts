/** More than this in one reply is a directory listing, not pictures to look at. */
const MAXIMUM_REFERENCED_IMAGES = 24;

// `![alt](src)` is already drawn in place by MarkdownImage, and a web address is
// not a workspace file, so neither may turn into a thumbnail.
const EMBEDS_AND_URLS = /!\[[^\]]*\]\([^)]*\)|\b(?!file:)[a-z][a-z0-9+.-]*:\/\/[^\s)>\]`]+/gi;

// In order: a link target, an inline code span, a bare path in the text.
const REFERENCE = /\]\(\s*<?([^)>\n]+?)>?(?:\s+"[^"\n]*")?\s*\)|`([^`\n]+)`|([^\s"'`<>()[\]{}|*?,;=]+)/g;

const PATH_TOKEN = /[^\s"'`<>()[\]{}|*?,;=]+/g;

const isImagePath = (value: string): boolean => /[^\\/]\.(?:png|apng|jpe?g|gif|webp|svg|avif|bmp)$/i.test(value);

const decodeHref = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

// Drops a `:line` suffix and the punctuation that ends a sentence, not a path.
const cleanPath = (value: string): string => value.trim().replace(/[.:!]+$/, '').replace(/:\d+(?::\d+)?$/, '');

/** A code span is one path, possibly with spaces in it, or a command naming several. */
const pathsInCodeSpan = (code: string): string[] => {
  const isSinglePath = /^(?:~|\.{1,2})?[\\/]/.test(code) && !/\s(?:~|\.{1,2})?[\\/]|\s-/.test(code)
    && code.split(/\.[a-z]{3,4}\b/i).length === 2;
  return isSinglePath ? [code] : code.match(PATH_TOKEN) ?? [];
};

/**
 * The image files a reply names, in the order it names them. Used by
 * ReferencedImages to show them under the message.
 *
 * A link counts whatever it points at; in running text and code a bare
 * `logo.png` is too often just a word, so those need a directory.
 */
export function findReferencedImages(content: string): string[] {
  const found = new Set<string>();
  const text = content.replace(EMBEDS_AND_URLS, ' ');

  for (const [, href, code, bare] of text.matchAll(REFERENCE)) {
    const candidates = href
      ? [cleanPath(decodeHref(href))]
      : (code ? pathsInCodeSpan(code) : [bare]).map(cleanPath).filter((path) => /[\\/]/.test(path));
    for (const path of candidates) {
      if (isImagePath(path)) {
        found.add(path.replace(/^file:\/\//, ''));
      }
    }
    if (found.size >= MAXIMUM_REFERENCED_IMAGES) {
      break;
    }
  }
  return [...found].slice(0, MAXIMUM_REFERENCED_IMAGES);
}
