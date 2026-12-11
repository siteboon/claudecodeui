import { readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { AppError, decodeSettingsFile, readObjectRecord, writeFileAtomically } from '@/shared/utils.js';

type JsonRecord = Record<string, unknown>;

/**
 * Where one command hook lives: the CLI's JSON hooks file, the event it is
 * registered under, the command line to run, and the text that identifies the
 * hook as ours when it is looked up or removed. With `args`, `command` is a
 * program the CLI starts with those arguments and no shell: the form Claude
 * Code calls exec form.
 */
type SessionHookTarget = {
  filePath: string;
  event: string;
  command: string;
  args?: string[];
  marker: string;
};

/**
 * A command hook found in a hooks file: its command line, with the arguments
 * of an exec form hook after the program, and where it sits under its event.
 */
type InstalledSessionHook = {
  command: string;
  groupIndex: number;
  handlerIndex: number;
};

/** A hooks file as read, with what is needed to write it back in the same form. */
type HookFile = {
  document: JsonRecord;
  /** Indentation of the file's first nested key; two spaces for a new file. */
  indent: string;
  trailingNewline: boolean;
  /** Permission bits of the existing file; null when there is none yet. */
  mode: number | null;
  /** The byte order mark the file starts with. The file is written back in the encoding it names. */
  byteOrderMark: 'none' | 'utf8' | 'utf16le';
  /**
   * Where the document is written: the file itself, or the file a link
   * points at. A link stays a link, also one whose file does not exist yet.
   */
  writePath: string;
};

const BYTE_ORDER_MARKS = {
  utf8: Buffer.from([0xef, 0xbb, 0xbf]),
  utf16le: Buffer.from([0xff, 0xfe]),
};

const invalidFile = (filePath: string, reason: string): AppError => new AppError(
  `${filePath} ${reason}. Auto learn left it unchanged.`,
  { code: 'AUTO_LEARN_HOOK_FILE_INVALID', statusCode: 409 },
);

/**
 * Reads a hooks file. A missing file reads as an empty document, and so does
 * one that holds nothing: the CLIs load both as `{}`. The file is decoded the
 * way the Claude CLI decodes its settings, with or without a byte order mark,
 * in UTF-8 or UTF-16LE. A file that is not a JSON object is refused: writing
 * it back would drop whatever the user has in it.
 */
async function readHookFile(filePath: string): Promise<HookFile> {
  let bytes: Buffer;
  let mode: number;
  let writePath: string;
  try {
    bytes = await readFile(filePath);
    mode = (await stat(filePath)).mode & 0o777;
    writePath = await realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    // No file. A link whose file is gone names the place the new file goes to.
    const linkedPath = await readlink(filePath).then((target) => path.resolve(path.dirname(filePath), target), () => null);
    return {
      document: {},
      indent: '  ',
      trailingNewline: true,
      mode: null,
      byteOrderMark: 'none',
      writePath: linkedPath ?? filePath,
    };
  }

  const byteOrderMark = (['utf16le', 'utf8'] as const)
    .find((name) => bytes.subarray(0, BYTE_ORDER_MARKS[name].length).equals(BYTE_ORDER_MARKS[name])) ?? 'none';
  const text = decodeSettingsFile(bytes);
  if (!text.trim()) {
    return { document: {}, indent: '  ', trailingNewline: true, mode, byteOrderMark, writePath };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidFile(filePath, 'is not valid JSON');
  }
  const document = readObjectRecord(parsed);
  if (!document) {
    throw invalidFile(filePath, 'does not hold a JSON object');
  }

  return {
    document,
    indent: text.match(/^([ \t]+)"/m)?.[1] ?? '  ',
    trailingNewline: text.endsWith('\n'),
    mode,
    byteOrderMark,
    writePath,
  };
}

/**
 * Replaces the hooks file with the document, in the encoding it was read in.
 * A symlinked hooks file keeps its link: the new file lands on the link's
 * target.
 */
async function writeHookFile(file: HookFile, document: JsonRecord): Promise<void> {
  const text = JSON.stringify(document, null, file.indent) + (file.trailingNewline ? '\n' : '');
  const bytes = file.byteOrderMark === 'none'
    ? Buffer.from(text, 'utf8')
    : Buffer.concat([BYTE_ORDER_MARKS[file.byteOrderMark], Buffer.from(text, file.byteOrderMark)]);
  await writeFileAtomically(file.writePath, bytes, file.mode ?? 0o600);
}

/** The matcher groups registered for an event; refuses a shape the CLI itself would not load. */
function readEventGroups(document: JsonRecord, target: SessionHookTarget): JsonRecord[] {
  if (document.hooks === undefined) {
    return [];
  }
  const hooks = readObjectRecord(document.hooks);
  if (!hooks) {
    throw invalidFile(target.filePath, 'has a "hooks" value that is not an object');
  }
  const groups = hooks[target.event];
  if (groups === undefined) {
    return [];
  }
  if (!Array.isArray(groups) || !groups.every((group) => readObjectRecord(group))) {
    throw invalidFile(target.filePath, `has a "hooks.${target.event}" value that is not a list of objects`);
  }
  return groups as JsonRecord[];
}

/** The command of a hook and the arguments of an exec form hook, in the order the CLI runs them. */
const readCommandParts = (hook: unknown): string[] => {
  const { command, args } = readObjectRecord(hook) ?? {};
  return [command, ...(Array.isArray(args) ? args : [])].filter((part): part is string => typeof part === 'string');
};

const isOwnHook = (hook: unknown, marker: string): boolean => (
  readCommandParts(hook).some((part) => part.includes(marker))
);

const groupHooks = (group: JsonRecord): unknown[] => (Array.isArray(group.hooks) ? group.hooks : []);

/**
 * Used by the Auto learn service to register, look up and remove its session
 * hook in a CLI's JSON hooks file (`hooks.<event>[].hooks[]`, the layout
 * Claude Code and Codex share). Every other key and hook in the file is
 * written back as it was read.
 */
export const sessionHookConfig = {
  /**
   * The command hook carrying the marker, as the file holds it: its command
   * line, the index of its matcher group, and its index inside that group.
   * Codex names a hook by these two positions. Null when the event holds no
   * such hook.
   */
  async locate(target: SessionHookTarget): Promise<InstalledSessionHook | null> {
    const { document } = await readHookFile(target.filePath);
    for (const [groupIndex, group] of readEventGroups(document, target).entries()) {
      const hooks = groupHooks(group);
      const handlerIndex = hooks.findIndex((hook) => isOwnHook(hook, target.marker));
      if (handlerIndex >= 0) {
        return { command: readCommandParts(hooks[handlerIndex]).join(' '), groupIndex, handlerIndex };
      }
    }
    return null;
  },

  /** True when the event holds a command hook carrying the marker. */
  async isInstalled(target: SessionHookTarget): Promise<boolean> {
    return await sessionHookConfig.locate(target) !== null;
  },

  /**
   * Adds the command hook as a matcher group of its own. A hook of ours that
   * is already there has its command and its arguments replaced: a moved Node
   * binary or script gives one entry with the new command.
   */
  async install(target: SessionHookTarget): Promise<void> {
    const file = await readHookFile(target.filePath);
    const document = structuredClone(file.document);
    const groups = readEventGroups(document, target);
    const wanted = { command: target.command, ...(target.args ? { args: target.args } : {}) };

    const existing = groups.flatMap(groupHooks).find((hook) => isOwnHook(hook, target.marker)) as JsonRecord | undefined;
    if (existing) {
      const hasSameArgs = JSON.stringify(existing.args) === JSON.stringify(wanted.args);
      if (existing.command === wanted.command && hasSameArgs) {
        return;
      }
      delete existing.args;
      Object.assign(existing, wanted);
    } else {
      const hooks = readObjectRecord(document.hooks) ?? {};
      hooks[target.event] = [...groups, { hooks: [{ type: 'command', ...wanted }] }];
      document.hooks = hooks;
    }
    await writeHookFile(file, document);
  },

  /**
   * Removes the command hook and nothing else. A matcher group, the event key
   * and the `hooks` object go only when this removal left them empty.
   */
  async remove(target: SessionHookTarget): Promise<void> {
    const file = await readHookFile(target.filePath);
    const document = structuredClone(file.document);
    const groups = readEventGroups(document, target);
    if (!groups.some((group) => groupHooks(group).some((hook) => isOwnHook(hook, target.marker)))) {
      return;
    }

    const remainingGroups = groups.flatMap((group) => {
      const hooks = groupHooks(group);
      const remainingHooks = hooks.filter((hook) => !isOwnHook(hook, target.marker));
      if (remainingHooks.length === hooks.length) {
        return [group];
      }
      return remainingHooks.length > 0 ? [{ ...group, hooks: remainingHooks }] : [];
    });

    const hooks = document.hooks as JsonRecord;
    if (remainingGroups.length > 0) {
      hooks[target.event] = remainingGroups;
    } else {
      delete hooks[target.event];
      if (Object.keys(hooks).length === 0) {
        delete document.hooks;
      }
    }
    await writeHookFile(file, document);
  },
};
