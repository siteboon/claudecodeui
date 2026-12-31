import fsSync from 'node:fs';
import type { Dirent } from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import TOML from '@iarna/toml';
import Database from 'better-sqlite3';

import { sessionsDb } from '@/modules/database/index.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { parseFilesInputTag, toImageAttachments } from '@/shared/image-attachments.js';
import type { HistoryCacheDependencies } from '@/shared/index.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import { prepareTranscriptMessages } from '@/shared/message-unification.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  MemoryCitation,
  NormalizedMessage,
  SubagentActivity,
  SubagentInfo,
} from '@/shared/types.js';
import {
  AppError,
  createNormalizedMessage,
  generateMessageId,
  readNewlineDelimitedLines,
  readObjectRecord,
  sliceTailPage,
  truncateSubagentActivity,
} from '@/shared/utils.js';

const PROVIDER = 'codex';

/**
 * How far up the `~/.codex/sessions/<year>/<month>/<day>` tree a subagent
 * rollout is searched for when it is not next to its parent. Spawned agents
 * are written seconds after the parent, so one directory level up (the month)
 * already covers a run that crosses midnight.
 */
const SUBAGENT_LOOKUP_PARENT_LEVELS = 2;

/**
 * Upper bound on how much of a subagent's timeline is sent to the client. A
 * long-running agent can record hundreds of tool calls, and the transcript only
 * ever shows them behind a collapsed header, so shipping the whole history on
 * every load costs far more than it shows.
 */
const MAX_TRANSMITTED_SUBAGENT_ACTIVITIES = 200;
const PROJECTION_READ_BATCH_SIZE = 128;

type CodexHistoryResult = {
  messages: AnyRecord[];
  total?: number;
  hasMore?: boolean;
  offset?: number;
  limit?: number | null;
  tokenUsage?: unknown;
};

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * The reason Codex recorded for a turn that failed. Current CLIs write
 * `{ message }`; older ones wrote the API's JSON error body as one string.
 */
function readCodexTurnError(value: unknown): string | undefined {
  const text = readNonEmptyString(readObjectRecord(value)?.message ?? value);
  if (!text || !text.startsWith('{')) {
    return text;
  }
  try {
    const body = readObjectRecord(JSON.parse(text));
    return readNonEmptyString(readObjectRecord(body?.error)?.message)
      ?? readNonEmptyString(body?.message)
      ?? text;
  } catch {
    return text;
  }
}

function isVisibleCodexUserMessage(payload: AnyRecord | null | undefined): boolean {
  if (!payload || payload.type !== 'user_message') {
    return false;
  }

  if (payload.kind && payload.kind !== 'plain') {
    return false;
  }

  return typeof payload.message === 'string' && payload.message.trim().length > 0;
}

/**
 * Follows which turn a Codex rollout is inside as its rows stream past.
 *
 * Codex writes no per-row id — every line is `{timestamp, type, payload}` and
 * the `user_message` event that carries a prompt has no identity of its own —
 * so a turn id is the only durable address a user message has. Turns are
 * bracketed by rows that do carry `turn_id`: `task_started` opens one,
 * `turn_context` restates it, `task_complete` closes it, and the prompt is
 * written between them. That id is also exactly what `thread/fork` cuts at,
 * which is what makes "edit this message" and "fork from here" addressable
 * for Codex at all.
 *
 * `thread_rolled_back` retires the last N turns in place: the rows stay in the
 * file, but the turns are no longer part of the thread and the fork endpoint
 * refuses to cut at one. They are tracked here so a retired turn is never
 * offered as an anchor, rather than discovered when the fork fails.
 */
function createCodexTurnTracker() {
  /** Turn ids still part of the conversation, oldest first. */
  const liveTurnIds: string[] = [];
  const seenTurnIds = new Set<string>();
  const rolledBackTurnIds = new Set<string>();
  let currentTurnId: string | undefined;

  return {
    /** Feeds one rollout row in. */
    observe(entryType: unknown, payload: AnyRecord): void {
      if (entryType === 'event_msg' && payload.type === 'thread_rolled_back') {
        const retiredTurns = Number(payload.num_turns);
        for (let retired = 0; retired < retiredTurns && liveTurnIds.length > 0; retired++) {
          rolledBackTurnIds.add(liveTurnIds.pop() as string);
        }
        currentTurnId = undefined;
        return;
      }

      const turnId = readNonEmptyString(payload.turn_id);
      if (!turnId) {
        return;
      }
      currentTurnId = turnId;
      if (!seenTurnIds.has(turnId)) {
        seenTurnIds.add(turnId);
        liveTurnIds.push(turnId);
      }
    },
    /** The turn the rows being read belong to, or undefined outside one. */
    getCurrentTurnId(): string | undefined {
      return currentTurnId;
    },
    getLiveTurnIds(): string[] {
      return liveTurnIds;
    },
    isRolledBack(turnId: string): boolean {
      return rolledBackTurnIds.has(turnId);
    },
  };
}

/**
 * Reads the turns a Codex rollout still contains, oldest first.
 *
 * A separate pass rather than a by-product of the transcript reader: this runs
 * once when a message is edited, while the reader runs on every history fetch,
 * and both share the one rule for what a live turn is.
 */
async function readCodexLiveTurnIds(filePath: string): Promise<string[]> {
  const turns = createCodexTurnTracker();
  for await (const { line } of readCodexRolloutLines(filePath)) {
    if (!line.trim()) {
      continue;
    }
    let entry: AnyRecord;
    try {
      entry = JSON.parse(line) as AnyRecord;
    } catch {
      continue;
    }
    const payload = readObjectRecord(entry.payload);
    if (payload) {
      turns.observe(entry.type, payload);
    }
  }

  return turns.getLiveTurnIds();
}

/** Resolve reference-backed history without requiring the source to remain indexed. */
async function findCodexHistorySource(
  filePath: string,
  threadId: string,
  dependencies?: HistoryCacheDependencies,
): Promise<string | null> {
  const indexed = sessionsDb.getSessionByProviderSessionId(threadId);
  if (indexed?.provider === PROVIDER && indexed.jsonl_path) {
    await dependencies?.watch(indexed.jsonl_path);
    try {
      if ((await fsp.stat(indexed.jsonl_path)).isFile()) {
        return indexed.jsonl_path;
      }
    } catch {
      // The native CLI can archive a rollout without updating the app row.
    }
  }

  const found = await findCodexRollouts(filePath, [threadId], dependencies, false);
  return found.get(threadId) ?? null;
}

/**
 * Codex 0.160 paginated forks keep a frozen prefix in `history_base` instead
 * of copying it. Read each ancestor only through its recorded byte boundary,
 * then the child's own rows. `forked_from_id` alone also appears on copied
 * legacy rollouts and must never cause history to be included twice.
 */
async function* readCodexRolloutLines(
  filePath: string,
  dependencies?: HistoryCacheDependencies,
  endByteOffset?: number,
  ancestors = new Set<string>(),
  inheritedEndOrdinal?: number | null,
): AsyncGenerator<{ line: string; inheritedEndOrdinal?: number | null }> {
  await dependencies?.watch(filePath);
  const canonicalPath = await fsp.realpath(filePath);
  if (ancestors.has(canonicalPath) || ancestors.size >= 128) {
    throw new AppError('Codex fork history contains a cyclic or excessively deep source chain.', {
      code: 'CODEX_HISTORY_SOURCE_INVALID', statusCode: 502,
    });
  }
  if (endByteOffset !== undefined) {
    if ((await fsp.stat(canonicalPath)).size < endByteOffset) {
      throw new AppError('The source transcript is shorter than the Codex fork snapshot.', {
        code: 'CODEX_HISTORY_SOURCE_INVALID', statusCode: 502,
      });
    }
    if (endByteOffset === 0) return;
  }
  const nextAncestors = new Set(ancestors).add(canonicalPath);
  const stream = fsSync.createReadStream(canonicalPath, {
    ...(endByteOffset !== undefined ? { end: endByteOffset - 1 } : {}),
  });
  const lines = readNewlineDelimitedLines(stream);
  let readMetadata = false;
  try {
    for await (const line of lines) {
      let entry: AnyRecord | undefined;
      if (!readMetadata) {
        try { entry = readObjectRecord(JSON.parse(line)) ?? undefined; } catch { /* Skip malformed rows. */ }
      }
      if (entry?.type === 'session_meta') {
        readMetadata = true;
        const payload = readObjectRecord(entry.payload);
        if (payload?.history_base != null) {
          const base = readObjectRecord(payload.history_base);
          const threadId = readNonEmptyString(base?.thread_id);
          const offset = base?.end_byte_offset;
          if (!threadId || !/^[a-zA-Z0-9-]+$/.test(threadId)
            || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
            throw new AppError('Codex fork history has an invalid source boundary.', {
              code: 'CODEX_HISTORY_SOURCE_INVALID', statusCode: 502,
            });
          }
          const sourcePath = await findCodexHistorySource(canonicalPath, threadId, dependencies);
          if (!sourcePath) {
            throw new AppError('The source transcript referenced by this Codex fork is unavailable.', {
              code: 'CODEX_HISTORY_SOURCE_UNAVAILABLE', statusCode: 502,
            });
          }
          const ordinal = base?.end_ordinal_exclusive;
          // A byte-only reference can locate the durable event in the
          // rollout, but cannot establish visibility of a projection row.
          const endOrdinal = typeof ordinal === 'number' && Number.isSafeInteger(ordinal) && ordinal >= 0 ? ordinal : null;
          yield* readCodexRolloutLines(sourcePath, dependencies, offset, nextAncestors, endOrdinal);
        }
      }
      yield { line, inheritedEndOrdinal };
    }
  } finally {
    stream.destroy();
  }
}

/**
 * Reads the image attachments Codex records on `user_message` events.
 * Turns sent with `local_image` input items land in `local_images` as file
 * paths (verified against real rollout JSONL); the `images` array can carry
 * base64 data URLs, which are passed through as inline `data` attachments so
 * the UI can preview them without a file lookup.
 *
 * Exported for tests.
 */
export function extractCodexUserImages(
  payload: AnyRecord | null | undefined,
): Array<{ path?: string; data?: string }> | undefined {
  if (!payload) {
    return undefined;
  }

  const candidates = [
    ...(Array.isArray(payload.local_images) ? payload.local_images : []),
    ...(Array.isArray(payload.images) ? payload.images : []),
  ];

  const attachments: Array<{ path?: string; data?: string }> = [];
  for (const entry of candidates) {
    if (typeof entry !== 'string' || !entry.trim()) {
      continue;
    }
    if (entry.startsWith('data:')) {
      attachments.push({ data: entry });
    } else {
      attachments.push(...toImageAttachments([entry]));
    }
  }

  return attachments.length > 0 ? attachments : undefined;
}

function extractCodexTextContent(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : '';
  }

  return content
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return '';
      }

      const record = item as AnyRecord;
      if (
        (record.type === 'input_text' || record.type === 'output_text' || record.type === 'text')
        && typeof record.text === 'string'
      ) {
        return record.text;
      }

      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** Reads image inputs from a typed UserMessage item. */
function extractCodexTypedUserImages(
  content: unknown,
): Array<{ path?: string; data?: string }> | undefined {
  if (!Array.isArray(content)) {
    return undefined;
  }

  const attachments: Array<{ path?: string; data?: string }> = [];
  for (const rawEntry of content) {
    const entry = readObjectRecord(rawEntry);
    if (!entry) {
      continue;
    }

    const value = entry.type === 'local_image'
      ? readNonEmptyString(entry.path)
      : entry.type === 'image'
        ? readNonEmptyString(entry.image_url)
        : undefined;
    if (!value) {
      continue;
    }
    if (value.startsWith('data:')) {
      attachments.push({ data: value });
    } else {
      attachments.push(...toImageAttachments([value]));
    }
  }

  return attachments.length > 0 ? attachments : undefined;
}

/**
 * Reads the markdown out of Codex's `<proposed_plan>` envelope.
 *
 * Codex delivers a plan as a wrapped assistant message while Claude delivers
 * one as an `ExitPlanMode` call. Recognizing the envelope here lets both end up
 * on the same plan card instead of one provider showing a card and the other
 * showing prose with a stray tag in it. The closing tag is optional because a
 * streamed plan exposes the opening tag first.
 *
 * Exported for tests.
 */
export function readCodexProposedPlan(text: string): string | null {
  const openingTag = /^\s*<proposed_plan>[ \t]*(?:\r?\n)?/i;
  if (!openingTag.test(text)) {
    return null;
  }

  const body = text
    .replace(openingTag, '')
    .replace(/(?:\r?\n)?[ \t]*<\/proposed_plan>\s*$/i, '')
    .trim();

  return body || null;
}

/**
 * The block Codex appends to a reply that leaned on its memory files. It is
 * always the last thing in the message and is meant for programmatic parsing,
 * so it reads as raw XML when left in the prose.
 */
const CODEX_MEMORY_CITATION_BLOCK = /<oai-mem-citation>([\s\S]*?)<\/oai-mem-citation>\s*$/i;

/**
 * Lifts Codex's memory citations out of an assistant reply.
 *
 * The block names the memory files and line ranges the answer drew on, which is
 * worth showing — but as a footnote under the reply, not as markup inside it.
 * The trailing `<rollout_ids>` list is dropped: those are handles to earlier
 * rollouts that the transcript view has no way to open.
 *
 * Exported for tests.
 */
export function readCodexMemoryCitations(text: string): { text: string; memoryCitations?: MemoryCitation[] } {
  const block = CODEX_MEMORY_CITATION_BLOCK.exec(text);
  if (!block) {
    return { text };
  }

  const entries = /<citation_entries>([\s\S]*?)<\/citation_entries>/i.exec(block[1])?.[1] ?? '';
  const memoryCitations: MemoryCitation[] = [];
  for (const line of entries.split('\n')) {
    const entry = line.trim();
    if (!entry) {
      continue;
    }

    const noteMarker = entry.indexOf('|note=');
    const source = (noteMarker === -1 ? entry : entry.slice(0, noteMarker)).trim();
    if (!source) {
      continue;
    }

    const note = noteMarker === -1
      ? ''
      : entry.slice(noteMarker + '|note='.length).trim().replace(/^\[/, '').replace(/\]$/, '').trim();
    memoryCitations.push(note ? { source, note } : { source });
  }

  const prose = text.slice(0, block.index).trimEnd();
  return memoryCitations.length > 0 ? { text: prose, memoryCitations } : { text: prose };
}

function extractCodexToolOutput(output: unknown): string {
  if (typeof output === 'string') {
    return output;
  }

  if (!Array.isArray(output)) {
    return output == null ? '' : JSON.stringify(output);
  }

  return output
    .map((item) => {
      const record = readObjectRecord(item);
      return typeof record?.text === 'string' ? record.text : '';
    })
    .filter(Boolean)
    .join('');
}

// ─── Codex "code mode" exec scripts ─────────────────────────────────────────
// Newer Codex builds (and every Sol-family model) stop calling shell/patch
// tools directly. Instead they emit one `exec` custom tool call whose input is
// a small JavaScript program that awaits `tools.<name>({...})`. Persisting that
// program verbatim is what makes the transcript read as raw machinery, so it is
// parsed back into the operations it performs.

type CodexExecOperation =
  | { kind: 'shell'; command: string; justification?: string }
  | { kind: 'stdin'; chars: string }
  | { kind: 'patch'; patch: string }
  | { kind: 'search'; queries: string[] }
  | { kind: 'plan'; todos: CodexPlanTodo[] };

/** One step of a checklist, in the shape the shared todo renderer consumes. */
type CodexPlanTodo = { content: string; status: string };

/**
 * Decodes one JavaScript string literal (single, double or backtick quoted).
 *
 * Template literals with `${}` interpolation are returned with the expression
 * text intact — the transcript has no bindings to evaluate, and showing the
 * raw template is still far more readable than the surrounding program.
 */
function decodeJavaScriptStringLiteral(literal: string): string {
  if (literal.startsWith('"')) {
    try {
      return JSON.parse(literal) as string;
    } catch {
      return literal.slice(1, -1);
    }
  }

  return literal
    .slice(1, -1)
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([\\'`])/g, '$1');
}

/**
 * Returns the source of the argument list of the call that opens at
 * `openParenIndex`, skipping over parens that appear inside string literals.
 *
 * A plain regex cannot be used here: shell commands routinely embed `(`/`)`
 * and quotes, so the argument object has to be found by balancing.
 */
function readCallArguments(source: string, openParenIndex: number): string | null {
  let depth = 0;
  let quote: string | null = null;

  for (let index = openParenIndex; index < source.length; index += 1) {
    const character = source[index];

    if (quote) {
      if (character === '\\') {
        index += 1;
        continue;
      }
      if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }

    if (character === '(') {
      depth += 1;
      continue;
    }

    if (character === ')') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openParenIndex + 1, index);
      }
    }
  }

  return null;
}

/** Reads `key: "value"` / `"key": "value"` out of an object-literal source. */
function readStringProperty(objectSource: string, key: string): string | undefined {
  const pattern = new RegExp(
    `(?:["']${key}["']|\\b${key})\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)`,
    's',
  );
  const match = pattern.exec(objectSource);
  return match ? decodeJavaScriptStringLiteral(match[1]) : undefined;
}

/** Reads every `q: "..."` entry out of a `web__run` search-query array. */
function readSearchQueries(objectSource: string): string[] {
  const pattern = /(?:["']q["']|\bq)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gs;
  return Array.from(objectSource.matchAll(pattern), (match) => decodeJavaScriptStringLiteral(match[1]));
}

/**
 * Finds the patch body an `apply_patch` call is given.
 *
 * The program almost always assigns it to a local first
 * (`const patch = "*** Begin Patch..."; tools.apply_patch(patch)`), so the
 * argument itself is usually an identifier. Scanning the whole script for the
 * literal that carries the patch header covers both forms.
 */
function readPatchLiteral(source: string): string | undefined {
  const pattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gs;
  for (const match of source.matchAll(pattern)) {
    const decoded = decodeJavaScriptStringLiteral(match[1]);
    if (decoded.includes('*** Begin Patch')) {
      return decoded;
    }
  }
  return undefined;
}

/**
 * Reads the steps of an `update_plan` call made from an exec script.
 *
 * The script writes its argument as a JavaScript object literal with unquoted
 * keys, so it is not JSON — each `{step, status}` entry is matched directly.
 */
function readPlanSteps(objectSource: string): CodexPlanTodo[] {
  const todos: CodexPlanTodo[] = [];
  for (const entry of objectSource.matchAll(/\{([^{}]*)\}/g)) {
    const content = readStringProperty(entry[1], 'step') ?? readStringProperty(entry[1], 'content');
    if (content) {
      todos.push({ content, status: readStringProperty(entry[1], 'status') ?? 'pending' });
    }
  }

  return todos;
}

/**
 * Recovers commands a script keeps in a local array and maps over, which is how
 * Codex batches several shell calls:
 *   `const cmds = ["a", "b"]; await Promise.all(cmds.map(command => tools.shell_command({ command })))`
 * The call site then passes `{ command }` shorthand, so there is no literal to
 * read at the call itself.
 */
function readMappedCommandCandidates(source: string): string[] {
  const commands: string[] = [];
  const arrayPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([\s\S]*?)\]\s*;/g;
  const stringPattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/gs;

  for (const arrayMatch of source.matchAll(arrayPattern)) {
    if (!new RegExp(`\\b${arrayMatch[1]}\\.map\\s*\\(`).test(source)) {
      continue;
    }
    for (const stringMatch of arrayMatch[2].matchAll(stringPattern)) {
      commands.push(decodeJavaScriptStringLiteral(stringMatch[1]));
    }
  }

  return commands;
}

/**
 * Turns one Codex `exec` script into the operations it performs, in source
 * order. An empty result means the script did nothing recognizable and the
 * caller should fall back to showing it as code.
 *
 * Exported for tests.
 */
export function parseCodexExecScript(input: unknown): CodexExecOperation[] {
  const source = typeof input === 'string' ? input : String(input ?? '');
  if (!source.includes('tools.')) {
    return [];
  }

  const operations: CodexExecOperation[] = [];
  const callPattern = /tools\.([A-Za-z_0-9]+)\s*\(/g;
  /** Filled in lazily, and only once, for shorthand-argument shell calls. */
  let mappedCommands: string[] | null = null;

  for (const match of source.matchAll(callPattern)) {
    const toolName = match[1];
    const openParenIndex = match.index + match[0].length - 1;
    const argumentSource = readCallArguments(source, openParenIndex) ?? '';

    switch (toolName) {
      case 'shell_command':
      case 'exec_command': {
        const command = readStringProperty(argumentSource, 'command')
          ?? readStringProperty(argumentSource, 'cmd');
        if (command) {
          operations.push({
            kind: 'shell',
            command,
            justification: readStringProperty(argumentSource, 'justification'),
          });
          break;
        }

        if (mappedCommands === null) {
          mappedCommands = readMappedCommandCandidates(source);
          for (const mappedCommand of mappedCommands) {
            operations.push({ kind: 'shell', command: mappedCommand });
          }
        }
        break;
      }
      case 'write_stdin': {
        operations.push({ kind: 'stdin', chars: readStringProperty(argumentSource, 'chars') ?? '' });
        break;
      }
      case 'apply_patch': {
        const patch = readPatchLiteral(argumentSource) ?? readPatchLiteral(source);
        if (patch) {
          operations.push({ kind: 'patch', patch });
        }
        break;
      }
      case 'web__run':
      case 'web_search': {
        const queries = readSearchQueries(argumentSource);
        if (queries.length > 0) {
          operations.push({ kind: 'search', queries });
        }
        break;
      }
      case 'update_plan': {
        const todos = readPlanSteps(argumentSource);
        if (todos.length > 0) {
          operations.push({ kind: 'plan', todos });
        }
        break;
      }
      default:
        break;
    }
  }

  return operations;
}

// ─── Codex shell output ─────────────────────────────────────────────────────

type CodexShellOutput = {
  output: string;
  /** Set when the command has exited; `undefined` while it is still running. */
  exitCode?: number;
  /** Present while the command runs in the background under this cell id. */
  runningCellId?: string;
  truncated: boolean;
};

/**
 * Strips the two nested envelopes Codex wraps shell output in.
 *
 * The outer one reports on the sandbox *script* (`Script completed`, its wall
 * time, and `Output:`); the inner one reports on the *command* (`Exit code`,
 * its own wall time, an optional line count). Neither is useful in a chat
 * transcript, but the exit code decides whether the row is shown as failed, so
 * it is lifted out before the text is discarded.
 *
 * Exported for tests.
 */
export function cleanCodexShellOutput(rawOutput: string): CodexShellOutput {
  let output = rawOutput;
  let exitCode: number | undefined;
  let runningCellId: string | undefined;
  let truncated = false;

  const runningMatch = /^Script running with cell ID\s+(\S+)[^\n]*\n?/i.exec(output);
  if (runningMatch) {
    runningCellId = runningMatch[1];
    output = output.slice(runningMatch[0].length);
  } else {
    output = output.replace(/^Script (?:completed|failed)[^\n]*\n?/i, '');
  }

  output = output.replace(/^Wall time[^\n]*\n?/i, '');
  output = output.replace(/^Output:\s*\n?/i, '');
  output = output.replace(/^Script error:\s*\n?/i, '');

  const truncationMatch = /^Warning: truncated output[^\n]*\n(?:Total output lines:[^\n]*\n)?\n?/i.exec(output);
  if (truncationMatch) {
    truncated = true;
    output = output.slice(truncationMatch[0].length);
    output = output.replace(/^Script error:\s*\n?/i, '');
  }

  const exitCodeMatch = /^Exit code:\s*(-?\d+)[^\n]*\n?/i.exec(output);
  if (exitCodeMatch) {
    exitCode = Number.parseInt(exitCodeMatch[1], 10);
    output = output.slice(exitCodeMatch[0].length);
    output = output.replace(/^Wall time:[^\n]*\n?/i, '');
    output = output.replace(/^Total output lines:[^\n]*\n?/i, '');
    output = output.replace(/^Output:\s*\n?/i, '');
  }

  return { output, exitCode, runningCellId, truncated };
}

/**
 * `write_stdin` answers with a JSON envelope rather than plain text. Only its
 * `output` and `exit_code` matter to a reader.
 */
function readCodexStdinOutput(rawOutput: string): CodexShellOutput | null {
  const trimmed = rawOutput.trim();
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart === -1) {
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed.slice(jsonStart)) as AnyRecord;
    if (typeof parsed.output !== 'string') {
      return null;
    }
    return {
      output: parsed.output,
      exitCode: typeof parsed.exit_code === 'number' ? parsed.exit_code : undefined,
      truncated: false,
    };
  } catch {
    return null;
  }
}

// ─── Unified patches ────────────────────────────────────────────────────────

type CodexFileChange = {
  filePath: string;
  /** `add` and `delete` are rendered as a whole-file write/removal. */
  changeType: 'add' | 'update' | 'delete';
  oldText: string;
  newText: string;
};

/**
 * Rebuilds the before/after text of one unified diff.
 *
 * Only the hunks are available — never the whole file — so the reconstruction
 * keeps context lines in both sides and drops hunk headers. Feeding that pair
 * to the frontend's line differ reproduces exactly the additions, removals and
 * surrounding context the patch described, which is what Claude's `Edit` rows
 * already show.
 *
 * Exported for tests.
 */
export function unifiedDiffToTexts(unifiedDiff: string): { oldText: string; newText: string } {
  const oldLines: string[] = [];
  const newLines: string[] = [];

  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('@@') || line.startsWith('\\ No newline')) {
      continue;
    }
    if (line.startsWith('+')) {
      newLines.push(line.slice(1));
      continue;
    }
    if (line.startsWith('-')) {
      oldLines.push(line.slice(1));
      continue;
    }
    const contextLine = line.startsWith(' ') ? line.slice(1) : line;
    oldLines.push(contextLine);
    newLines.push(contextLine);
  }

  // A unified diff ends with a newline, which would otherwise reconstruct as a
  // phantom trailing blank line on both sides.
  if (oldLines[oldLines.length - 1] === '' && newLines[newLines.length - 1] === '') {
    oldLines.pop();
    newLines.pop();
  }

  return { oldText: oldLines.join('\n'), newText: newLines.join('\n') };
}

/**
 * Splits a `*** Begin Patch` body into one change per file.
 *
 * Exported for tests.
 */
export function parseCodexPatch(patch: string): CodexFileChange[] {
  const changes: CodexFileChange[] = [];
  const lines = patch.split('\n');
  let current: { filePath: string; changeType: CodexFileChange['changeType']; body: string[] } | null = null;

  const flush = () => {
    if (!current) {
      return;
    }
    const { oldText, newText } = unifiedDiffToTexts(current.body.join('\n'));
    changes.push({
      filePath: current.filePath,
      changeType: current.changeType,
      oldText: current.changeType === 'add' ? '' : oldText,
      newText: current.changeType === 'delete' ? '' : newText,
    });
    current = null;
  };

  for (const line of lines) {
    const fileHeader = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/.exec(line);
    if (fileHeader) {
      flush();
      const changeType = fileHeader[1].toLowerCase() as CodexFileChange['changeType'];
      current = { filePath: fileHeader[2].trim(), changeType, body: [] };
      continue;
    }

    if (line.startsWith('*** ')) {
      // `*** Begin Patch`, `*** End Patch`, `*** Move to:` — never diff content.
      continue;
    }

    current?.body.push(line);
  }

  flush();
  return changes;
}

/** Converts a `patch_apply_end` change map into the same per-file shape. */
function readPatchApplyChanges(changes: unknown): CodexFileChange[] {
  const record = readObjectRecord(changes);
  if (!record) {
    return [];
  }

  const parsed: CodexFileChange[] = [];
  for (const [filePath, rawChange] of Object.entries(record)) {
    const change = readObjectRecord(rawChange);
    if (!change) {
      continue;
    }
    const changeType = change.type === 'add' || change.type === 'delete' ? change.type : 'update';
    const { oldText, newText } = unifiedDiffToTexts(
      typeof change.unified_diff === 'string' ? change.unified_diff : '',
    );
    parsed.push({
      filePath,
      changeType,
      oldText: changeType === 'add' ? '' : oldText,
      newText: changeType === 'delete' ? '' : newText,
    });
  }

  return parsed;
}

/** Maps a file change onto the tool the frontend already renders diffs for. */
function fileChangeToToolMessage(change: CodexFileChange, timestamp: string, toolCallId: string): AnyRecord {
  const toolName = change.changeType === 'add' ? 'Write' : 'Edit';
  return {
    type: 'tool_use',
    timestamp,
    toolName,
    toolInput: JSON.stringify({
      file_path: change.filePath,
      old_string: change.oldText,
      new_string: change.newText,
      ...(change.changeType === 'delete' ? { deleted: true } : {}),
    }),
    toolCallId,
  };
}

/** Reads the `file_path` back out of a rendered file-change row. */
function readRowFilePath(row: AnyRecord): string {
  try {
    return String((JSON.parse(String(row.toolInput ?? '{}')) as AnyRecord).file_path ?? '');
  } catch {
    return '';
  }
}

/**
 * Rewrites the rows reconstructed from a patch call's input with the
 * authoritative diffs Codex reports once the patch has been applied.
 *
 * Rows are matched by path, never by position: `patch_apply_end` reports the
 * touched files in map order, which does not follow the order they appeared in
 * the patch body. Rows whose file the report does not mention are dropped
 * rather than left behind claiming an edit that never happened.
 */
function rewritePatchRows(
  rows: AnyRecord[],
  changes: CodexFileChange[],
  callId: string,
  messages: AnyRecord[],
): void {
  const rowsByPath = new Map<string, AnyRecord>();
  for (const row of rows) {
    rowsByPath.set(readRowFilePath(row), row);
  }

  const keptRows: AnyRecord[] = [];
  for (const [index, change] of changes.entries()) {
    const replacement = fileChangeToToolMessage(change, String(rows[0]?.timestamp ?? ''), `${callId}#${index}`);
    const existing = rowsByPath.get(change.filePath);
    if (existing) {
      existing.toolName = replacement.toolName;
      existing.toolInput = replacement.toolInput;
      keptRows.push(existing);
      rowsByPath.delete(change.filePath);
      continue;
    }

    replacement.timestamp = rows[0]?.timestamp ?? replacement.timestamp;
    keptRows.push(replacement);
    messages.push(replacement);
  }

  for (const surplus of rowsByPath.values()) {
    const position = messages.indexOf(surplus);
    if (position !== -1) {
      messages.splice(position, 1);
    }
  }

  rows.splice(0, rows.length, ...keptRows);
}

// ─── Subagents ──────────────────────────────────────────────────────────────

type CodexSpawnSource = {
  threadId: string;
  endOrdinal?: number | null;
};

type CodexSubagentRecord = {
  toolCallId: string;
  message: AnyRecord;
  agentPath?: string;
  agentThreadId?: string;
  model?: string;
  spawnSources: readonly CodexSpawnSource[];
  legacyDelivery?: boolean;
  legacyScope?: string;
  position: number;
};

type CodexParentAnswer = {
  author: string;
  output: string;
  message: AnyRecord;
  legacyScope?: string;
  position: number;
};

type CodexSubagentTurn = {
  id: string;
  status: SubagentInfo['status'];
  outcome?: string;
  finalItemId?: string;
};

type CodexSubagentActivity = {
  entry: SubagentActivity;
  itemId?: string;
  cwd?: string;
  turnId?: string;
  finalAnswer?: boolean;
  fromCanonicalItem?: true;
  beforeCheckpoint?: boolean;
  inProgress?: boolean;
};

type CodexProjectedSubagent = {
  threadId: string;
  agentPath?: string;
  model?: string;
  turn?: CodexSubagentTurn;
  rolloutOffset?: number;
  pendingAnswer?: { itemId: string; text: string };
  fileChangeFallbacks: Map<string, 'empty' | 'malformed' | 'partial'>;
  activity: CodexSubagentActivity[];
  earlierActivity: Map<string, Pick<CodexSubagentActivity, 'entry' | 'turnId'>[]>;
  activityCount: number;
  backfill?: (
    limit: number,
    omit: (item: CodexSubagentActivity) => boolean,
  ) => Promise<CodexSubagentActivity[]>;
};

function parseCodexSubagentMessage(payload: AnyRecord): {
  author: string;
  messageType: string;
  result: string;
} | null {
  const text = extractCodexTextContent(payload.content);
  const header = /Message Type:\s*([^\r\n]+)[\s\S]*?Sender:\s*([^\r\n]+)[\s\S]*?Payload:\s*\r?\n([\s\S]*)/i.exec(text);
  const author = readNonEmptyString(payload.author) || header?.[2]?.trim();
  if (!author) {
    return null;
  }

  return {
    author,
    messageType: header?.[1]?.trim().toUpperCase() || 'MESSAGE',
    result: header?.[3]?.trim() || '',
  };
}

function parseCodexHistoryRecord(json: string | null): AnyRecord | undefined {
  try {
    return json ? readObjectRecord(JSON.parse(json)) ?? undefined : undefined;
  } catch {
    return undefined;
  }
}

function normalizeProjectedSubagentItem(item: AnyRecord, timestamp?: string): SubagentActivity[] {
  if (item.type === 'agentMessage') {
    const content = readNonEmptyString(item.text);
    return content ? [{ kind: 'text', content, timestamp }] : [];
  }

  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary)
      ? item.summary.filter((part: unknown) => typeof part === 'string' && part.trim()).join('\n')
      : '';
    return summary ? [{ kind: 'thinking', content: summary, timestamp }] : [];
  }

  const toolId = readNonEmptyString(item.id);
  if (!toolId) {
    return [];
  }

  const base = { kind: 'tool' as const, timestamp, toolId };
  const isError = item.status === 'failed' || item.status === 'declined' || Boolean(item.error);
  switch (item.type) {
    case 'commandExecution':
      return [{
        ...base,
        toolName: 'Bash',
        toolInput: { command: item.command },
        toolResult: item.status === 'inProgress' && item.aggregatedOutput == null ? null : {
          content: typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : undefined,
          isError: isError || (typeof item.exitCode === 'number' && item.exitCode !== 0),
        },
      }];
    case 'fileChange':
      return (Array.isArray(item.changes) ? item.changes : []).flatMap<SubagentActivity>((change: AnyRecord, index: number) => {
        const filePath = readNonEmptyString(change?.path);
        const diff = change?.diff;
        const kind = typeof change?.kind === 'string' ? change.kind : change?.kind?.type;
        if (!filePath || typeof diff !== 'string' || (kind !== 'add' && kind !== 'delete' && kind !== 'update')) {
          return [];
        }

        const activity = {
          ...base,
          toolId: `${toolId}_${index}`,
          toolResult: item.status === 'inProgress' ? null : { isError },
        };
        if (kind === 'add') {
          return [{ ...activity, toolName: 'Write', toolInput: { file_path: filePath, content: diff } }];
        }

        const { oldText, newText } = kind === 'delete'
          ? { oldText: diff, newText: '' }
          : unifiedDiffToTexts(diff);
        return [{
          ...activity,
          toolName: 'Edit',
          toolInput: { file_path: filePath, old_string: oldText, new_string: newText },
        }];
      });
    case 'webSearch':
      return [{ ...base, toolName: 'WebSearch', toolInput: { query: item.query } }];
    case 'mcpToolCall':
      return [{
        ...base,
        toolName: item.server ? `mcp__${item.server}__${item.tool}` : (item.tool ?? 'MCP'),
        toolInput: item.arguments,
        toolResult: item.status === 'inProgress' ? null : {
          content: readNonEmptyString(item.error?.message)
            ?? (item.result == null ? undefined : JSON.stringify(item.result)),
          isError,
        },
      }];
    default:
      return [];
  }
}

function resolveSubagentPath(filePath: string, cwd?: string): string {
  if (cwd) {
    // Durable patch results use resolved paths even when the call used a
    // relative one. Use the recorded platform's path syntax for both forms.
    if (path.posix.isAbsolute(cwd)) filePath = path.posix.resolve(cwd, filePath);
    else if (path.win32.isAbsolute(cwd)) filePath = path.win32.resolve(cwd, filePath);
  }
  return filePath;
}

function subagentFilePath(entry: SubagentActivity, cwd?: string): string | undefined {
  const filePath = readNonEmptyString(readObjectRecord(entry.toolInput)?.file_path);
  return filePath ? resolveSubagentPath(filePath, cwd) : undefined;
}

/** Correlates the same native item across JSONL and SQLite without collapsing repeated text. */
function subagentActivityKey(
  entry: SubagentActivity,
  itemId: string | undefined,
  cwd?: string,
): string | undefined {
  if (!itemId) {
    return undefined;
  }
  // Wire calls use a display name, while projected MCP entries keep the protocol name.
  const toolName = entry.toolName?.startsWith('mcp__') ? humanizeCodexToolName(entry.toolName) : entry.toolName;
  return JSON.stringify([itemId, entry.kind, toolName, subagentFilePath(entry, cwd)]);
}

/** Read the SQLite location configured by the rollout's owning Codex home. */
async function codexHistoryDatabaseHomes(
  profileHome: string,
  projectPath: string,
  dependencies?: HistoryCacheDependencies,
): Promise<string[]> {
  const configPath = path.join(profileHome, 'config.toml');
  await dependencies?.watch(configPath);
  try {
    const config = readObjectRecord(TOML.parse(await fsp.readFile(configPath, 'utf8')));
    const configured = readNonEmptyString(config?.sqlite_home)?.trim();
    if (configured) return [path.resolve(profileHome, configured)];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR') dependencies?.skip();
    // A missing config still allows the environment default.
  }

  const environmentSqliteHome = process.env.CODEX_SQLITE_HOME?.trim();
  if (environmentSqliteHome) {
    const environmentCodexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
    const activeProfile = await fsp.realpath(environmentCodexHome).catch(() => undefined);
    const rolloutProfile = await fsp.realpath(profileHome).catch(() => undefined);
    if (activeProfile && activeProfile === rolloutProfile) {
      // SDK runs set the project cwd. The standalone app-server opens its
      // shared store at startup, before receiving the thread's cwd.
      return [...new Set([
        path.resolve(projectPath || process.cwd(), environmentSqliteHome),
        path.resolve(process.cwd(), environmentSqliteHome),
      ])];
    }
  }
  return [profileHome];
}

/**
 * Codex can project spawn events into SQLite without writing them to the parent
 * rollout. Join on the parent thread and exact call id; task names can be reused.
 * Open the database beside this rollout's sessions tree so profiles stay isolated.
 */
async function readProjectedSubagents(
  parentFilePath: string,
  parentThreadId: string,
  projectPath: string,
  records: ReadonlyMap<string, CodexSubagentRecord>,
  retainedDatabases: Database.Database[],
  dependencies?: HistoryCacheDependencies,
): Promise<Map<string, CodexProjectedSubagent[]>> {
  const histories = new Map<string, CodexProjectedSubagent[]>();
  let directory = path.dirname(parentFilePath);
  while (!['sessions', 'archived_sessions'].includes(path.basename(directory))) {
    const parent = path.dirname(directory);
    if (parent === directory) {
      return histories;
    }
    directory = parent;
  }

  for (const sqliteHome of await codexHistoryDatabaseHomes(path.dirname(directory), projectPath, dependencies)) {
    const databaseHistories = await readProjectedSubagentDatabase(sqliteHome, parentThreadId, records, retainedDatabases, dependencies);
    for (const [callId, history] of databaseHistories) {
      const candidates = histories.get(callId);
      if (!candidates) histories.set(callId, [history]);
      else if (candidates[0].threadId === history.threadId) candidates.push(history);
    }
  }
  return histories;
}

/** Read one owning database without correlating items across independent snapshots. */
async function readProjectedSubagentDatabase(
  sqliteHome: string,
  parentThreadId: string,
  records: ReadonlyMap<string, CodexSubagentRecord>,
  retainedDatabases: Database.Database[],
  dependencies?: HistoryCacheDependencies,
): Promise<Map<string, CodexProjectedSubagent>> {
  const histories = new Map<string, CodexProjectedSubagent>();
  const databasePath = path.join(sqliteHome, 'thread_history_1.sqlite');
  const databaseExists = await dependencies?.watch(databasePath);
  // A WAL commit can leave the main file untouched. SQLite can create an
  // empty WAL just by reading a database, before any writer has committed.
  await dependencies?.watch(`${databasePath}-wal`, { emptyIsMissing: true });
  // A rollback-journal transaction can finish by deleting only the journal.
  await dependencies?.watch(`${databasePath}-journal`);
  let database: Database.Database | undefined;
  try {
    database = new Database(databasePath, {
      readonly: true,
      fileMustExist: true,
      timeout: 100,
    });
    // SQLite's writer advances the durable checkpoint, turns and items in
    // one transaction. Take one read snapshot of all three.
    const projectionDatabase = database;
    const projectionVersion = projectionDatabase.pragma('data_version', { simple: true });
    database.exec('BEGIN');
    const hasUpdatedOrdinal = database.prepare(
      "SELECT 1 FROM pragma_table_info('thread_items') WHERE name = 'updated_at_ordinal'",
    ).get();
    const spawnOrdinalColumn = hasUpdatedOrdinal ? 'updated_at_ordinal' : 'NULL';
    const spawnItems = database.prepare<[string], { item_id: string; item_json: string; updated_ordinal: number | null }>(`
      SELECT item_id, item_json, ${spawnOrdinalColumn} AS updated_ordinal FROM thread_items
      WHERE thread_id = ? AND item_type = 'subAgentActivity'
    `);
    const projectionState = database.prepare<[string], { next_rollout_byte_offset: number }>(`
      SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id = ?
    `);
    // Older projection schemas can still identify explicit final-answer phases.
    const hasFinalItemId = database.prepare(
      "SELECT 1 FROM pragma_table_info('thread_turns') WHERE name = 'final_agent_item_id'",
    ).get();
    const finalItemColumn = hasFinalItemId ? 'final_agent_item_id' : 'NULL';
    const latestTurn = database.prepare<[string], {
      turn_id: string;
      status: string;
      error_json: string | null;
      final_item_id: string | null;
    }>(`
      SELECT turn_id, status, error_json, ${finalItemColumn} AS final_item_id
      FROM thread_turns AS current
      WHERE current.thread_id = ? ORDER BY current.rollout_ordinal DESC LIMIT 1
    `);
    type ActivityRow = { turn_id: string; item_id: string; created_at_ms: number; item_json: string };
    const activityItems = database.prepare<[string], ActivityRow>(`
      SELECT turn_id, item_id, created_at_ms, item_json FROM thread_items
      WHERE thread_id = ? AND item_type IN ('agentMessage', 'reasoning', 'commandExecution', 'fileChange', 'webSearch', 'mcpToolCall')
      ORDER BY rollout_ordinal DESC
    `);

    const activityFromRow = (row: ActivityRow, item: AnyRecord): CodexSubagentActivity[] => {
      const createdAt = new Date(row.created_at_ms);
      const timestamp = Number.isNaN(createdAt.getTime()) ? undefined : createdAt.toISOString();
      const finalAnswer = item.type === 'agentMessage' && typeof item.phase === 'string'
        ? item.phase === 'final_answer' : undefined;
      return normalizeProjectedSubagentItem(item, timestamp).reverse().map((entry) => ({
        entry, itemId: readNonEmptyString(row.item_id), turnId: row.turn_id, finalAnswer,
        inProgress: item.status === 'inProgress',
      }));
    };

    const spawnsByThread = new Map<string, Map<string, { item: AnyRecord; updatedOrdinal: number | null }>>();
    const spawnThreadIds = new Set([...records.values()].flatMap((record) => record.spawnSources.map(({ threadId }) => threadId)));
    let rowsRead = 0;
    for (const threadId of spawnThreadIds) {
      const spawns = new Map<string, { item: AnyRecord; updatedOrdinal: number | null }>();
      spawnsByThread.set(threadId, spawns);
      for (const row of spawnItems.iterate(threadId)) {
        if (++rowsRead % PROJECTION_READ_BATCH_SIZE === 0) {
          await setImmediate();
        }
        const spawn = parseCodexHistoryRecord(row.item_json);
        if (spawn?.kind === 'started' && records.has(row.item_id)) {
          spawns.set(row.item_id, { item: spawn, updatedOrdinal: row.updated_ordinal });
        }
      }
    }

    for (const [callId, record] of records) {
      const spawn = record.spawnSources
        .map(({ threadId, endOrdinal }) => {
          const projected = spawnsByThread.get(threadId)?.get(callId);
          if (!projected || endOrdinal === null) return undefined;
          // The last update describes the association in the current row.
          // Its original ordinal may refer to an older version of that row.
          const { item, updatedOrdinal } = projected;
          if (endOrdinal !== undefined
            && (updatedOrdinal === null || !Number.isSafeInteger(updatedOrdinal) || updatedOrdinal < 0
              || updatedOrdinal >= endOrdinal)) return undefined;
          return item;
        })
        .find((item) => {
          const childId = readNonEmptyString(item?.agentThreadId);
          return childId && (!record.agentThreadId || childId === record.agentThreadId);
        });
      const threadId = record.agentThreadId ?? readNonEmptyString(spawn?.agentThreadId);
      if (!threadId || threadId === parentThreadId) {
        continue;
      }

      const row = latestTurn.get(threadId);
      const turn: CodexSubagentTurn | undefined = row && {
        id: row.turn_id,
        status: row.status === 'completed' ? 'completed'
          : row.status === 'failed' ? 'failed'
            : row.status === 'interrupted' ? 'stopped' : 'running',
        outcome: readNonEmptyString(parseCodexHistoryRecord(row.error_json)?.message)?.trim() || undefined,
        finalItemId: readNonEmptyString(row.final_item_id),
      };
      const activity: CodexSubagentActivity[] = [];
      const earlierActivity: CodexProjectedSubagent['earlierActivity'] = new Map();
      const fileChangeFallbacks: CodexProjectedSubagent['fileChangeFallbacks'] = new Map();
      let pendingAnswer: CodexProjectedSubagent['pendingAnswer'];
      let consumedFinalItem: string | undefined;
      let activityCount = 0;
      for (const row of activityItems.iterate(threadId)) {
        // Preserve the exact count without monopolizing the request thread.
        if (++rowsRead % PROJECTION_READ_BATCH_SIZE === 0) {
          await setImmediate();
        }
        const item = parseCodexHistoryRecord(row.item_json);
        if (!item) {
          continue;
        }
        if (turn && row.turn_id === turn.id && item.type === 'agentMessage'
          && (turn.finalItemId ? row.item_id === turn.finalItemId : item.phase === 'final_answer')) {
          const text = readNonEmptyString(item.text);
          if (turn.status === 'completed' && !turn.outcome && text) {
            turn.outcome = text;
            consumedFinalItem = row.item_id;
            continue;
          }
          if (turn.status === 'running' && text) pendingAnswer ??= { itemId: row.item_id, text };
        }
        if (item.type === 'fileChange') {
          const changes = item.changes;
          if (!Array.isArray(changes) || changes.length === 0) {
            fileChangeFallbacks.set(JSON.stringify([row.turn_id, row.item_id]), Array.isArray(changes) ? 'empty' : 'malformed');
            continue;
          }
        }
        const items = activityFromRow(row, item);
        if (item.type === 'fileChange' && items.length < item.changes.length) {
          fileChangeFallbacks.set(JSON.stringify([row.turn_id, row.item_id]), items.length ? 'partial' : 'malformed');
        }
        activityCount += items.length;
        for (const item of items) {
          const { entry, itemId } = item;
          // Retain one extra row so removing the final answer during rollout
          // reconciliation still leaves a full display tail.
          if (activity.length < MAX_TRANSMITTED_SUBAGENT_ACTIVITIES + 1) {
            activity.push({ ...item, entry: truncateSubagentActivity(entry) });
          } else if (itemId) {
            // Keep only the identity of items outside the display limit.
            const filePath = readNonEmptyString(readObjectRecord(entry.toolInput)?.file_path);
            const identity = { kind: entry.kind, toolName: entry.toolName,
              toolInput: filePath ? { file_path: filePath } : undefined };
            const saved = { entry: identity, turnId: row.turn_id };
            const entries = earlierActivity.get(itemId);
            if (entries) entries.push(saved);
            else earlierActivity.set(itemId, [saved]);
          }
        }
      }

      const rolloutOffset = projectionState.get(threadId)?.next_rollout_byte_offset;
      if (!spawn && !row && !activityCount && !fileChangeFallbacks.size && rolloutOffset === undefined) {
        continue;
      }
      // Only a trimmed tail with projected file activity can lose display
      // slots to a patch report. Retain the open connection for those cases.
      const backfill: CodexProjectedSubagent['backfill'] = activityCount > activity.length
        && activity.some(({ entry }) => subagentFilePath(entry) !== undefined)
        ? async (limit, omit) => {
          const entries: CodexSubagentActivity[] = [];
          try {
            if (projectionDatabase.pragma('data_version', { simple: true }) !== projectionVersion) {
              dependencies?.skip();
              return entries;
            }
            projectionDatabase.exec('BEGIN');
            let projectedCount = 0;
            for (const row of activityItems.iterate(threadId)) {
              if (++rowsRead % PROJECTION_READ_BATCH_SIZE === 0) await setImmediate();
              if (row.item_id === consumedFinalItem && row.turn_id === turn?.id) continue;
              const item = parseCodexHistoryRecord(row.item_json);
              if (!item) continue;
              for (const projected of activityFromRow(row, item)) {
                if (++projectedCount <= activity.length || omit(projected)) continue;
                entries.push({ ...projected, entry: truncateSubagentActivity(projected.entry) });
                if (entries.length === limit) break;
              }
              if (entries.length === limit) break;
            }
            projectionDatabase.exec('COMMIT');
            // Never combine the cached ranking or count with a changed store.
            if (projectionDatabase.pragma('data_version', { simple: true }) === projectionVersion) {
              return entries.reverse();
            }
          } catch {
            if (projectionDatabase.inTransaction) projectionDatabase.exec('ROLLBACK');
          }
          dependencies?.skip();
          return [];
        } : undefined;
      histories.set(callId, {
        threadId,
        agentPath: readNonEmptyString(spawn?.agentPath),
        model: readNonEmptyString(spawn?.model),
        turn,
        rolloutOffset,
        pendingAnswer,
        fileChangeFallbacks,
        activity: activity.reverse(),
        earlierActivity,
        activityCount,
        backfill,
      });
    }
    database.exec('COMMIT');
    // End the read transaction before awaiting rollout I/O. The connection's
    // data_version lets backfill reject changes without blocking the writer.
    if ([...histories.values()].some((history) => history.backfill)) {
      retainedDatabases.push(database);
      database = undefined;
    }
  } catch {
    if (databaseExists || database) dependencies?.skip();
    // Do not return individual children from an incomplete SQLite snapshot.
    histories.clear();
  } finally {
    database?.close();
  }
  return histories;
}

/**
 * Finds Codex rollouts by the native thread ID in their names. A child prefers
 * the parent's date tree. Search the owning profile for any remaining IDs in
 * one pass, including archived rollouts and later years.
 */
async function findCodexRollouts(
  parentFilePath: string,
  threadIds: Iterable<string>,
  dependencies?: HistoryCacheDependencies,
  searchNearby = true,
): Promise<Map<string, string>> {
  const remaining = new Set(threadIds);
  const matches = new Map<string, string>();
  if (remaining.size === 0) return matches;

  const directories = new Map<string, Dirent[]>();
  async function readDirectory(directory: string): Promise<Dirent[]> {
    const previous = directories.get(directory);
    if (previous) return previous;
    await dependencies?.watch(directory);
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(directory, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') dependencies?.skip();
      entries = [];
    }
    directories.set(directory, entries);
    return entries;
  }

  async function search(directory: string, depth: number): Promise<void> {
    if (remaining.size === 0) return;
    const entries = await readDirectory(directory);
    for (const entry of entries) {
      // A link can point outside the owning profile and mask its real rollout.
      if (!entry.isFile()) continue;
      // Strip the native timestamp as a unit, so child names that share
      // a suffix cannot both claim the same rollout.
      const id = /^rollout-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?([a-zA-Z0-9-]+)\.jsonl$/
        .exec(entry.name)?.[1];
      if (id && remaining.delete(id)) matches.set(id, path.join(directory, entry.name));
      if (remaining.size === 0) return;
    }
    if (depth > 0) {
      for (const entry of entries) {
        if (entry.isDirectory()) await search(path.join(directory, entry.name), depth - 1);
        if (remaining.size === 0) return;
      }
    }
  }

  const parentDirectory = path.dirname(parentFilePath);
  let storage = parentDirectory;
  while (!['sessions', 'archived_sessions'].includes(path.basename(storage))) {
    const ancestor = path.dirname(storage);
    if (ancestor === storage) break;
    storage = ancestor;
  }
  const hasProfile = path.dirname(storage) !== storage;
  const profile = hasProfile ? path.dirname(storage) : undefined;
  let canonicalProfile: string | undefined;
  if (profile) {
    await dependencies?.watch(profile);
    canonicalProfile = await fsp.realpath(profile).catch(() => undefined);
    if (!canonicalProfile) {
      dependencies?.skip();
      return matches;
    }
  }

  const searchRoot = async (directory: string, depth: number) => {
    if (remaining.size === 0) return;
    await dependencies?.watch(directory);
    if (canonicalProfile) {
      const resolved = await fsp.realpath(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') dependencies?.skip();
        return undefined;
      });
      if (!resolved) return;
      const relative = path.relative(canonicalProfile, resolved);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return;
    }
    await search(directory, depth);
  };

  if (searchNearby) {
    let directory = parentDirectory;
    for (let level = 0; level <= SUBAGENT_LOOKUP_PARENT_LEVELS; level += 1) {
      await searchRoot(directory, level);
      if (remaining.size === 0) return matches;
      // A flat archive is itself a storage root. Climbing above it can
      // enter another profile containing an older copy of the same ID.
      if (!hasProfile || directory === storage) break;
      directory = path.dirname(directory);
    }
  }

  if (profile) {
    for (const name of ['sessions', 'archived_sessions']) {
      await searchRoot(path.join(profile, name), 3);
    }
  }
  return matches;
}

type CodexSubagentTranscript = {
  activity: SubagentActivity[];
  activityCount: number;
  hasResumed?: boolean;
  turn?: CodexSubagentTurn;
  nickname?: string;
  agentPath?: string;
  model?: string;
};

function observeCodexSubagentTurn(
  previous: CodexSubagentTurn | undefined,
  payload: AnyRecord,
  id: string | undefined,
): CodexSubagentTurn | undefined {
  if (!id) {
    return previous;
  }
  if (payload.type === 'task_started' || payload.type === 'turn_started') {
    return { id, status: 'running' };
  }
  // A late terminal event can target the turn that the latest start replaced.
  if (previous && previous.id !== id) {
    return previous;
  }
  if (payload.type === 'turn_aborted') {
    return { id, status: 'stopped' };
  }
  if (payload.type === 'task_complete' || payload.type === 'turn_complete') {
    const error = readObjectRecord(payload.error);
    const priorAnswer = previous?.status === 'completed' ? previous.outcome : undefined;
    return {
      id,
      status: error ? 'failed' : 'completed',
      outcome: error ? readNonEmptyString(error.message)?.trim()
        : readNonEmptyString(payload.last_agent_message) ?? priorAnswer,
    };
  }
  return previous;
}

/** Adapt durable core TurnItems to the same presentation as projected app-server items. */
function normalizeCanonicalSubagentItem(item: AnyRecord, timestamp: string): SubagentActivity[] {
  const type = readNonEmptyString(item.type);
  if (!type) {
    return [];
  }
  const normalized: AnyRecord = { ...item, type: type[0].toLowerCase() + type.slice(1) };
  if (type === 'AgentMessage') {
    const content: unknown[] = Array.isArray(item.content) ? item.content : [];
    normalized.text = content.map((part) => readNonEmptyString(readObjectRecord(part)?.text) ?? '').join('');
  } else if (type === 'Reasoning') {
    normalized.summary = item.summary_text;
  } else if (type === 'CommandExecution') {
    if (Array.isArray(item.command)) {
      // Keep argument boundaries legible without assuming a shell syntax for
      // recorded commands from another platform.
      normalized.command = item.command
        .filter((part: unknown): part is string => typeof part === 'string')
        .map((part: string) => /^[a-z0-9_@%+=:,./-]+$/i.test(part) ? part : JSON.stringify(part))
        .join(' ');
    }
    normalized.exitCode = item.exit_code;
    const streams = [item.stdout, item.stderr].filter((part): part is string => typeof part === 'string');
    normalized.aggregatedOutput = item.aggregated_output ?? item.formatted_output
      ?? (streams.length ? streams.filter(Boolean).join('\n') : undefined);
  } else if (type === 'FileChange') {
    normalized.changes = Object.entries(readObjectRecord(item.changes) ?? {})
      .sort(([first], [second]) => first.localeCompare(second))
      .flatMap(([filePath, change]) => {
        const changeRecord = readObjectRecord(change);
        return changeRecord ? [{
          path: filePath,
          kind: changeRecord.type,
          diff: changeRecord.unified_diff ?? changeRecord.content,
        }] : [];
      });
  }
  if (normalized.status === 'in_progress') {
    normalized.status = 'inProgress';
  }
  return normalizeProjectedSubagentItem(normalized, timestamp);
}

/**
 * Flattens a spawned agent's own rollout into the shared activity timeline.
 *
 * The subagent's transcript is the same format as the parent's, so its shell
 * and patch calls go through the same translation and end up rendered by the
 * same components as the main thread's.
 */
async function readCodexSubagentTranscript(
  filePath: string,
  projection: CodexProjectedSubagent | undefined,
  size: number | undefined,
  dependencies?: HistoryCacheDependencies,
): Promise<CodexSubagentTranscript> {
  // Compare against the durable checkpoint, since parent delivery time does
  // not identify a child turn and may reflect a delayed mailbox delivery.
  const projectionBehind = size !== undefined && projection?.rolloutOffset !== undefined
    && size > projection.rolloutOffset;
  const useProjection = Boolean(projection?.activityCount);
  const projectedTurn = projection?.turn;
  const completedProjection = projectedTurn?.status === 'completed' && !projectedTurn.outcome
    ? projectedTurn : undefined;
  const recoveringAnswerTurn = projectedTurn?.status === 'running' ? projectedTurn : completedProjection;
  let completionText: string | undefined;
  let completionItemId: string | undefined;
  let completionTurnId: string | undefined;
  let completionInSuffix = false;
  let coveredWireAnswer: { turnId: string; itemId?: string; content: string } | undefined;
  const checkpoint = projectionBehind ? projection?.rolloutOffset : undefined;
  const missingCheckpoint = Boolean(projectedTurn && projection?.rolloutOffset === undefined);
  let sawProjectedTurn = false;
  const transcript: CodexSubagentTranscript = { activity: [], activityCount: 0 };
  const activity: CodexSubagentActivity[] = [];
  const wireIndices = new Map<string, number | null>();
  const canonicalIndices = new Map<string, number | null>();
  const pendingResults = new Map<string, CodexSubagentActivity[]>();
  const directPatches = new Map<string, CodexSubagentActivity[]>();
  let execPatch: { callId: string; turnId: string; groups: CodexSubagentActivity[][] } | undefined;
  const patchResults = new Map<SubagentActivity, {
    event?: NonNullable<SubagentActivity['toolResult']>;
    wire?: string;
    unreported?: boolean;
  }>();
  const terminalWireResults = new Set<SubagentActivity>();
  const projectedPatchFailures = new Map<string, NonNullable<SubagentActivity['toolResult']>>();
  const completePatchReports = new Map<string, { itemId: string; turnId: string; cwd?: string; paths: Set<string> }>();
  const earlierActivityKeys = new Map<string, Set<string | undefined>>();
  let cwd: string | undefined;
  let rolloutTurnId: string | undefined;

  const earlierKeysFor = (itemId: string | undefined, itemCwd?: string, turnId?: string) => {
    if (!itemId) return undefined;
    const earlier = projection?.earlierActivity.get(itemId);
    if (!earlier) return undefined;
    const key = JSON.stringify([itemId, itemCwd, turnId]);
    let keys = earlierActivityKeys.get(key);
    if (!keys) {
      keys = new Set(earlier.filter((row) => !turnId || row.turnId === turnId)
        .map(({ entry }) => subagentActivityKey(entry, itemId, itemCwd)));
      earlierActivityKeys.set(key, keys);
    }
    return keys;
  };

  const addActivity = (
    entry: SubagentActivity,
    itemId: string | undefined,
    details: Pick<CodexSubagentActivity, 'turnId' | 'finalAnswer' | 'fromCanonicalItem' | 'beforeCheckpoint'> = {},
  ) => {
    const key = subagentActivityKey(entry, itemId, cwd);
    const canonical = details.fromCanonicalItem;
    const item: CodexSubagentActivity = { entry, itemId, cwd, ...details };
    const matchingIndices = canonical ? wireIndices : canonicalIndices;
    const match = key ? matchingIndices.get(key) : undefined;
    if (key && typeof match === 'number') {
      const retained = activity[match];
      if (!retained.turnId || !item.turnId || retained.turnId === item.turnId) {
        const canonicalEntry = canonical ? item.entry : retained.entry;
        const wireEntry = canonical ? retained.entry : item.entry;
        if (canonicalEntry.toolInput === undefined || (canonicalEntry.toolName === 'Bash'
          && typeof readObjectRecord(canonicalEntry.toolInput)?.command !== 'string')) {
          canonicalEntry.toolInput = wireEntry.toolInput;
        }
        if (canonical) {
          const wireResult = retained.entry.toolResult;
          const canonicalResult = item.entry.toolResult;
          if (wireResult) {
            item.entry.toolResult = canonicalResult
              ? { ...canonicalResult, content: canonicalResult.content ?? wireResult.content }
              : wireResult;
          }
          // Keep the object already referenced by pendingResults and the
          // terminal-result set, while updating its canonical fields.
          Object.assign(retained.entry, item.entry);
          retained.turnId ??= item.turnId;
          retained.finalAnswer = item.finalAnswer ?? retained.finalAnswer;
          retained.fromCanonicalItem = true;
        } else {
          retained.turnId ??= item.turnId;
          retained.finalAnswer ??= item.finalAnswer;
          retained.beforeCheckpoint = item.beforeCheckpoint;
        }
        matchingIndices.delete(key);
        return retained;
      }
    }

    if (key) {
      // An exec call can expand into several shell rows. Keep ambiguous
      // siblings instead of treating them as repeat copies of one command.
      const ownIndices = canonical ? canonicalIndices : wireIndices;
      ownIndices.set(key, ownIndices.has(key) ? null : activity.length);
    }
    activity.push(item);
    return item;
  };

  let projectedActivity = projection?.activity ?? [];
  const projectedIndices = new Map<string, number[]>();
  const indexProjectedActivities = () => {
    projectedIndices.clear();
    for (const [index, item] of projectedActivity.entries()) {
      if (!item.itemId) continue;
      const indices = projectedIndices.get(item.itemId);
      if (indices) indices.push(index);
      else projectedIndices.set(item.itemId, [index]);
    }
  };
  indexProjectedActivities();

  const projectedIndexFor = (item: CodexSubagentActivity): number | undefined => {
    if (!item.itemId) return undefined;
    const key = subagentActivityKey(item.entry, item.itemId, item.cwd);
    return projectedIndices.get(item.itemId)?.find((index) =>
      (!item.turnId || item.turnId === projectedActivity[index].turnId)
      && subagentActivityKey(projectedActivity[index].entry, item.itemId, item.cwd) === key);
  };

  const matchesResultTurn = (target: CodexSubagentActivity, explicitTurnId: string | undefined): boolean => {
    if (!explicitTurnId) return true;
    const match = target.turnId ? undefined : projectedIndexFor(target);
    const targetTurn = target.turnId ?? (match === undefined ? undefined : projectedActivity[match].turnId);
    return !targetTurn || targetTurn === explicitTurnId;
  };

  // The prefix can contain tools SQLite does not render, such as update_plan,
  // or the input for a tool whose output is first visible in the suffix.
  const endOfSnapshot = size === undefined ? undefined : size - 1;
  // Standalone activity rows do not establish turn or checkpoint coverage.
  const hasProjectionCoverage = projection?.rolloutOffset !== undefined || Boolean(projectedTurn && useProjection);
  const segments = checkpoint
    ? [{ start: 0, end: checkpoint - 1, projected: true }, { start: checkpoint, end: endOfSnapshot, projected: false }]
    : size === 0 ? [] : [{
      start: 0, end: endOfSnapshot, projected: !projectionBehind && hasProjectionCoverage,
    }];
  for (const { start, end, projected } of segments) {
    const stream = fsSync.createReadStream(filePath, { start, end });
    try {
      for await (const line of readNewlineDelimitedLines(stream)) {
        const entry = parseCodexHistoryRecord(line);
        const payload = readObjectRecord(entry?.payload);
        if (!entry || !payload) {
          continue;
        }

        if (missingCheckpoint && projectedTurn && payload.turn_id === projectedTurn.id) {
          sawProjectedTurn = true;
        }
        const readRolloutActivity = !useProjection || !projected || (missingCheckpoint && transcript.hasResumed);
        if (entry.type === 'session_meta') {
          // A resumed rollout can add a second, sparser session_meta.
          transcript.nickname = readNonEmptyString(payload.agent_nickname) ?? transcript.nickname;
          transcript.agentPath = readNonEmptyString(payload.agent_path) ?? transcript.agentPath;
          cwd = readNonEmptyString(payload.cwd) ?? cwd;
          continue;
        }
        if (entry.type === 'turn_context') {
          transcript.model = readNonEmptyString(payload.model) ?? transcript.model;
          cwd = readNonEmptyString(payload.cwd) ?? cwd;
          rolloutTurnId = readNonEmptyString(payload.turn_id) ?? rolloutTurnId;
          continue;
        }
        if (completedProjection && entry.type === 'event_msg'
          && payload.turn_id === completedProjection.id
          && (payload.type === 'task_complete' || payload.type === 'turn_complete')
          && !readObjectRecord(payload.error)) {
          completionText ??= readNonEmptyString(payload.last_agent_message);
          completionTurnId = completedProjection.id;
        }
        if (entry.type === 'event_msg') {
          if (payload.type === 'task_started' || payload.type === 'turn_started') {
            rolloutTurnId = readNonEmptyString(payload.turn_id) ?? rolloutTurnId;
          }
          const previousTurn = transcript.turn ?? projectedTurn;
          const explicitTurnId = readNonEmptyString(payload.turn_id);
          const activeAbortTurnId = payload.type === 'turn_aborted' && previousTurn?.status === 'running'
            && rolloutTurnId === previousTurn.id ? rolloutTurnId : undefined;
          const eventTurnId = explicitTurnId ?? activeAbortTurnId;
          // Without an offset, the same running turn can finish by exact ID.
          // A different turn needs a start after the projected turn's anchor.
          const completesProjectedTurn = missingCheckpoint && previousTurn?.status === 'running'
            && previousTurn.id === projectedTurn?.id && eventTurnId === previousTurn.id
            && (payload.type === 'task_complete' || payload.type === 'turn_complete' || payload.type === 'turn_aborted');
          const resumedWithoutCheckpoint = sawProjectedTurn && eventTurnId !== projectedTurn?.id;
          if (!projectedTurn || (!projected && projectionBehind) || completesProjectedTurn || resumedWithoutCheckpoint) {
            const observed = observeCodexSubagentTurn(previousTurn, payload, eventTurnId);
            if (observed !== previousTurn) {
              if (previousTurn && observed?.id !== previousTurn.id) transcript.hasResumed = true;
              transcript.turn = observed;
            }
          }
          if (payload.type === 'patch_apply_end' && typeof payload.success === 'boolean') {
            const callId = readNonEmptyString(payload.call_id);
            if (callId) {
              const isError = !payload.success;
              const result = {
                isError,
                content: isError ? (readNonEmptyString(payload.stderr) ?? readNonEmptyString(payload.stdout) ?? 'Patch failed') : '',
              };
              const turnId = explicitTurnId ?? rolloutTurnId;
              const direct = directPatches.get(JSON.stringify([turnId, callId]))
                ?? directPatches.get(JSON.stringify([undefined, callId]));
              const projectedFile = turnId && (
                projectedIndices.get(callId)?.some((index) => {
                  const item = projectedActivity[index];
                  return item.turnId === turnId && subagentFilePath(item.entry) !== undefined;
                })
                || projection?.earlierActivity.get(callId)?.some((item) =>
                  item.turnId === turnId && subagentFilePath(item.entry) !== undefined)
              );
              const changes = readObjectRecord(payload.changes);
              let nested: CodexSubagentActivity[] | undefined;
              // Code mode assigns a fresh exec UUID to each nested tool call.
              // Multiple patch operations require an unambiguous path match.
              if (!direct && execPatch && turnId === execPatch.turnId
                && /^exec-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(callId)) {
                const paths = new Set<string | undefined>(Object.keys(changes ?? {})
                  .map((filePath) => resolveSubagentPath(filePath, cwd)));
                const matches = execPatch.groups.filter((group) => group.some(({ entry }) =>
                  paths.has(subagentFilePath(entry, cwd))));
                nested = matches.length === 1 ? matches[0] : execPatch.groups.length === 1 ? execPatch.groups[0] : undefined;
                if (nested) execPatch.groups.splice(execPatch.groups.indexOf(nested), 1);
              }
              const targets = direct ?? nested ?? [];
              if (turnId && projectedFile && (readRolloutActivity || (missingCheckpoint && turnId === projectedTurn?.id))) {
                const key = JSON.stringify([turnId, callId]);
                if (isError) projectedPatchFailures.set(key, result);
                else projectedPatchFailures.delete(key);
              }
              const timestamp = readNonEmptyString(entry.timestamp);
              const applied = !isError && changes && (direct || nested || projectedFile)
                ? normalizeCanonicalSubagentItem({ type: 'FileChange', id: callId, status: 'completed', changes },
                  timestamp ?? new Date(0).toISOString()) : undefined;
              // A complete report owns the file set for wire-only rows. Keep
              // the call rows if the event omits or cannot represent the changes.
              const reported = applied && applied.length > 0 && changes && applied.length === Object.keys(changes).length;
              for (const target of targets) {
                const patch = patchResults.get(target.entry)!;
                patch.event = result;
                patch.unreported = Boolean(reported);
              }
              if (reported) {
                // Legacy events can omit the turn ID or changes. Only an
                // anchored nonempty report can remove projected files.
                if (turnId) {
                  const paths = new Set(applied.map((entry) => subagentFilePath(entry, cwd))
                    .filter((filePath): filePath is string => filePath !== undefined));
                  completePatchReports.set(JSON.stringify([turnId, callId]), { itemId: callId, turnId, cwd, paths });
                }
                for (const change of applied) {
                  const row = addActivity(change, callId, {
                    turnId, fromCanonicalItem: true, beforeCheckpoint: !readRolloutActivity,
                  });
                  patchResults.set(row.entry, { event: result });
                }
              }
            }
          }
          if (payload.type === 'item_completed') {
            const item = readObjectRecord(payload.item);
            if (!item) continue;
            const itemId = readNonEmptyString(item.id);
            const turnId = readNonEmptyString(payload.turn_id);
            const knownTurn = (transcript.turn ?? projectedTurn)?.id;
            const phase = item.type === 'AgentMessage' ? readNonEmptyString(item.phase) : undefined;
            const finalAnswer = phase ? phase === 'final_answer' : undefined;
            const answerTurn = recoveringAnswerTurn
              ?? (!projectedTurn && !readRolloutActivity ? transcript.turn : undefined);
            const recoversOutcome = turnId && turnId === answerTurn?.id
              && item.type === 'AgentMessage'
              && (answerTurn.finalItemId ? itemId === answerTurn.finalItemId : finalAnswer);
            const fileChangeFallback = item.type === 'FileChange' && projection?.fileChangeFallbacks.get(JSON.stringify([turnId, itemId]));
            // Empty patches are represented in SQLite even if the entire
            // projection contains no rendered activity.
            const replayTurn = missingCheckpoint ? turnId === knownTurn : readRolloutActivity;
            const replayActivity = fileChangeFallback === 'malformed' || fileChangeFallback === 'partial'
              || (replayTurn && !((projected || missingCheckpoint) && fileChangeFallback === 'empty'));
            if (replayActivity || recoversOutcome) {
              const timestamp = readNonEmptyString(entry.timestamp) ?? new Date(0).toISOString();
              for (const normalized of normalizeCanonicalSubagentItem(item, timestamp)) {
                if (recoversOutcome && normalized.content) {
                  completionText = normalized.content;
                  completionItemId = itemId;
                  completionTurnId = turnId;
                  completionInSuffix = projectionBehind && !projected;
                }
                if (replayActivity) {
                  if (fileChangeFallback === 'partial') {
                    // A surviving projected file may still use this array
                    // index for a different file.
                    normalized.toolId = `${normalized.toolId}_recovered`;
                  }
                  addActivity(normalized, itemId, {
                    turnId, finalAnswer, fromCanonicalItem: true, beforeCheckpoint: !readRolloutActivity,
                  });
                }
              }
            }
          }
          continue;
        }

        if (entry.type !== 'response_item') {
          continue;
        }
        const timestamp = readNonEmptyString(entry.timestamp);
        const turnId = readNonEmptyString(payload.turn_id) ?? rolloutTurnId;
        const knownTurn = (transcript.turn ?? projectedTurn)?.id;
        const unrelatedTurn = missingCheckpoint && turnId && turnId !== knownTurn;
        // Without an offset, a wire message needs an explicit or inherited
        // rollout turn ID before it can supplement the projected activity.
        const readWireActivity = missingCheckpoint ? turnId === knownTurn : readRolloutActivity;
        const answerTurn = projectedTurn ? recoveringAnswerTurn : transcript.turn;
        if (!readWireActivity && turnId && turnId === answerTurn?.id
          && payload.type === 'message' && payload.role === 'assistant' && payload.phase === 'final_answer') {
          const itemId = readNonEmptyString(payload.id);
          const expectedId = answerTurn.finalItemId;
          const content = extractCodexTextContent(payload.content).trim();
          // The checkpoint can cover activity without supplying a turn row.
          // Retain the marked answer for the exact turn observed in the rollout.
          if (content && (!expectedId || itemId === expectedId || (!itemId && !coveredWireAnswer?.itemId))) {
            coveredWireAnswer = { turnId, itemId, content };
          }
        }
        if (readWireActivity && payload.type === 'message' && payload.role === 'assistant') {
          const content = extractCodexTextContent(payload.content).trim();
          if (content) {
            const phase = readNonEmptyString(payload.phase);
            addActivity({ kind: 'text', content, timestamp }, readNonEmptyString(payload.id), {
              turnId: turnId ?? knownTurn,
              finalAnswer: phase ? phase === 'final_answer' : undefined,
              beforeCheckpoint: !readRolloutActivity,
            });
          }
        } else if (readWireActivity && payload.type === 'reasoning') {
          const summary = Array.isArray(payload.summary)
            ? payload.summary.map((item: AnyRecord) => item?.text).filter(Boolean).join('\n')
            : '';
          if (summary.trim()) {
            addActivity({ kind: 'thinking', content: summary, timestamp }, readNonEmptyString(payload.id), {
              beforeCheckpoint: !readRolloutActivity,
            });
          }
        } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
          if (unrelatedTurn || (missingCheckpoint && !turnId)) continue;
          const callId = readNonEmptyString(payload.call_id) ?? generateMessageId('codex-subagent-call');
          if ((projected || missingCheckpoint) && payload.name === 'apply_patch'
            && projection?.fileChangeFallbacks.get(JSON.stringify([turnId, callId])) === 'empty') continue;
          const targets: CodexSubagentActivity[] = [];
          const directTargets: CodexSubagentActivity[] = [];
          const execGroups = new Map<number, CodexSubagentActivity[]>();
          const earlier = projected ? earlierKeysFor(callId, cwd, turnId) : undefined;
          for (const { execPatchIndex, ...child } of translateCodexToolCall(payload, callId)) {
            const row = { ...child, timestamp };
            // These projected rows are outside the displayed tail. Their
            // identities already suppress the full replay, including results.
            if (earlier?.has(subagentActivityKey(row, callId, cwd))) {
              continue;
            }
            const retained = addActivity(row, callId, { turnId, beforeCheckpoint: !readRolloutActivity });
            if (payload.name === 'apply_patch' || execPatchIndex !== undefined) {
              if (!patchResults.has(retained.entry)) patchResults.set(retained.entry, {});
            }
            if (execPatchIndex !== undefined) {
              const group = execGroups.get(execPatchIndex);
              if (group) group.push(retained);
              else execGroups.set(execPatchIndex, [retained]);
            } else if (payload.name === 'apply_patch') {
              directTargets.push(retained);
            } else {
              targets.push(retained);
            }
          }
          if (payload.name === 'apply_patch') {
            directPatches.set(JSON.stringify([turnId, callId]), directTargets);
            pendingResults.set(callId, directTargets);
          } else {
            if (payload.name === 'exec') {
              execPatch = turnId && execGroups.size ? { callId, turnId, groups: [...execGroups.values()] } : undefined;
            }
            pendingResults.set(callId, targets.slice(-1));
          }
        } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
          const callId = readNonEmptyString(payload.call_id);
          if (!callId || unrelatedTurn) continue;
          if (execPatch?.callId === callId && execPatch.turnId === turnId) execPatch = undefined;
          const targets = pendingResults.get(callId);
          if (!targets?.length) continue;
          const explicitTurnId = readNonEmptyString(payload.turn_id);
          const output = extractCodexToolOutput(payload.output);
          for (const target of targets) {
            if (!matchesResultTurn(target, explicitTurnId)) continue;
            const patch = patchResults.get(target.entry);
            const recorded = target.fromCanonicalItem ? target.entry.toolResult : undefined;
            if (patch) {
              patch.wire = output;
            } else if (target.entry.toolName === 'Bash') {
              const cleaned = cleanCodexShellOutput(output);
              if (cleaned.runningCellId) continue;
              target.entry.toolResult = recorded
                ? { ...recorded, content: recorded.content ?? cleaned.output }
                : { content: cleaned.output, isError: cleaned.exitCode !== undefined && cleaned.exitCode !== 0 };
              // A missing checkpoint can be bypassed only for a known turn
              // with both the call and the terminal result anchored to it.
              if (missingCheckpoint && turnId && turnId === knownTurn
                && turnId === target.turnId && cleaned.exitCode !== undefined) {
                terminalWireResults.add(target.entry);
              }
            } else {
              // Wire output can supply a missing body. The canonical result
              // owns the terminal status and any recorded error message.
              target.entry.toolResult = recorded
                ? { ...recorded, content: recorded.content ?? output }
                : { content: output, isError: false };
            }
            if (projectionBehind && !projected) terminalWireResults.add(target.entry);
          }
        }
      }
    } catch (error) {
      // The file can go away, or stop being readable, after it was found. That
      // is reported by the stream while it is read, not when it is opened. The
      // agent's panel then shows what was read so far, and the next request
      // reads the file again instead of reusing this partial history.
      console.warn(`Error reading Codex subagent rollout ${filePath}:`, error instanceof Error ? error.message : String(error));
      dependencies?.skip();
      break;
    } finally {
      stream.destroy();
    }
  }

  const turn = transcript.turn ?? projectedTurn;
  const pendingAnswer = turn?.id === projectedTurn?.id ? projection?.pendingAnswer : undefined;
  const recoveredOutcome = turn?.id === completionTurnId ? completionText : undefined;
  let finalItemId = turn?.id === projectedTurn?.id ? projectedTurn?.finalItemId ?? pendingAnswer?.itemId : undefined;
  let legacyAnswerText: string | undefined;
  if (recoveredOutcome) finalItemId ??= completionItemId;
  if (turn?.status === 'completed') {
    const coveredAnswer = coveredWireAnswer?.turnId === turn.id ? coveredWireAnswer : undefined;
    const rolloutAnswer = transcript.turn?.outcome ?? recoveredOutcome ?? coveredAnswer?.content;
    // Only an exact completed item beyond the checkpoint supersedes the preview.
    const updatedAnswer = completionInSuffix && completionItemId && completionItemId === finalItemId
      ? recoveredOutcome : undefined;
    let outcome = turn.outcome ?? updatedAnswer ?? pendingAnswer?.text ?? recoveredOutcome;
    let answerIndex = -1;
    let lastTextIndex = -1;
    let idlessFinalIndex = -1;
    for (let index = activity.length - 1; index >= 0; index -= 1) {
      const item = activity[index];
      if (item.turnId !== turn.id || item.entry.kind !== 'text') continue;
      if (lastTextIndex < 0) lastTextIndex = index;
      if (finalItemId ? item.itemId === finalItemId : item.finalAnswer) {
        answerIndex = index;
        break;
      }
      if (idlessFinalIndex < 0 && !item.itemId && item.finalAnswer && !item.fromCanonicalItem) {
        idlessFinalIndex = index;
      }
    }
    // An explicitly final wire message can recover a missing projected item
    // when neither the exact item nor the terminal event supplied its text.
    if (answerIndex < 0 && !outcome) answerIndex = idlessFinalIndex;
    const lastText = activity[lastTextIndex];
    if (answerIndex < 0 && !finalItemId && lastText && !lastText.fromCanonicalItem
      && lastText.finalAnswer === undefined && lastText.entry.content === outcome?.trim()) {
      answerIndex = lastTextIndex;
    }
    if (answerIndex >= 0) {
      const [answer] = activity.splice(answerIndex, 1);
      finalItemId ??= answer.itemId;
      outcome ??= answer.entry.content;
    }
    if (!outcome && coveredAnswer) {
      outcome = coveredAnswer.content;
      finalItemId ??= coveredAnswer.itemId;
    }
    // Older wire records may omit the ID of an explicitly marked final
    // answer. The resolved text can identify that copy alongside an exact ID.
    if (finalItemId && outcome) {
      for (let index = activity.length - 1; index >= 0; index -= 1) {
        const item = activity[index];
        if (item.turnId === turn.id && !item.itemId && item.finalAnswer
          && item.entry.content?.trim() === outcome.trim()) {
          activity.splice(index, 1);
        }
      }
    }
    if (outcome && !turn.outcome) transcript.turn = { ...turn, outcome };
    if (!finalItemId && answerIndex < 0 && rolloutAnswer && outcome === rolloutAnswer) {
      legacyAnswerText = truncateSubagentActivity({ kind: 'text', content: rolloutAnswer }).content;
    }
  }

  const omittedPatchFile = (entry: SubagentActivity, turnId?: string, itemId?: string): boolean => {
    if (!turnId || !itemId) return false;
    const report = completePatchReports.get(JSON.stringify([turnId, itemId]));
    if (!report) return false;
    const filePath = subagentFilePath(entry, report.cwd);
    return filePath !== undefined && !report.paths.has(filePath);
  };

  if (completePatchReports.size && projection?.backfill) {
    const omit = ({ entry, turnId, itemId }: CodexSubagentActivity) => omittedPatchFile(entry, turnId, itemId);
    const limit = projectedActivity.filter(omit).length;
    if (limit) {
      const older = await projection.backfill(limit, omit);
      if (older.length) {
        projectedActivity = older.concat(projectedActivity);
        indexProjectedActivities();
      }
    }
  }

  const merged = projectedActivity.map(({ entry }) => entry);
  const prefixExtras: SubagentActivity[] = [];
  const suffixExtras: SubagentActivity[] = [];
  for (const item of activity) {
    if (omittedPatchFile(item.entry, item.turnId, item.itemId)) continue;
    const match = projectedIndexFor(item);
    const patch = patchResults.get(item.entry);
    if (patch?.unreported && match === undefined && !item.fromCanonicalItem) continue;
    // A patch event owns the outcome even if a later wire output is just {}.
    if (patch?.event) {
      item.entry.toolResult = patch.event;
    } else if (patch?.wire !== undefined && !item.entry.toolResult
      && (match === undefined || !merged[match].toolResult)) {
      item.entry.toolResult = { content: patch.wire, isError: false };
    }
    if (match === undefined) {
      const key = subagentActivityKey(item.entry, item.itemId, item.cwd);
      const earlierMatch = earlierKeysFor(item.itemId, item.cwd, item.turnId)?.has(key);
      if (!earlierMatch) {
        (item.beforeCheckpoint ? prefixExtras : suffixExtras).push(item.entry);
      }
    } else if (item.fromCanonicalItem && item.entry.toolResult !== null) {
      const { toolInput, toolName, toolResult: result } = item.entry;
      const prior = merged[match];
      merged[match] = {
        ...item.entry,
        timestamp: prior.timestamp ?? item.entry.timestamp,
        toolInput: toolInput === undefined || (toolName === 'Bash' && typeof readObjectRecord(toolInput)?.command !== 'string')
          ? prior.toolInput : toolInput,
        toolResult: result && { ...result, content: result.content ?? prior.toolResult?.content },
      };
    } else if (patch?.event) {
      merged[match] = { ...merged[match], toolResult: patch.event };
    } else if (item.entry.toolResult) {
      const projectedItem = projectedActivity[match];
      const terminalResult = terminalWireResults.has(item.entry)
        && (!missingCheckpoint || item.turnId === projectedItem.turnId);
      const needsAnchoredResult = missingCheckpoint && projectedItem.inProgress && item.entry.toolName === 'Bash';
      const prior = merged[match].toolResult;
      // Without an offset, the same turn must own the terminal result even
      // when the projection has no partial output.
      if (needsAnchoredResult ? terminalResult
        : prior == null || (projectedItem.inProgress && terminalResult)) {
        merged[match] = { ...merged[match], toolResult: item.entry.toolResult };
      } else if (!projectedItem.inProgress && prior && prior.content === undefined
        && item.entry.toolResult.content !== undefined) {
        merged[match] = { ...merged[match], toolResult: { ...prior, content: item.entry.toolResult.content } };
      }
    }
  }
  let duplicate = -1;
  if (turn?.status === 'completed' && (finalItemId || legacyAnswerText)) {
    for (let index = projectedActivity.length - 1; index >= 0; index -= 1) {
      const item = projectedActivity[index];
      if (item.turnId !== turn.id || item.entry.kind !== 'text') continue;
      if (finalItemId && item.itemId !== finalItemId) continue;
      // Without an item ID, matching answer text can identify only the last
      // text row of this turn, since earlier progress can use the same text.
      if (finalItemId || (item.finalAnswer !== false && item.entry.content === legacyAnswerText)) {
        duplicate = index;
      }
      break;
    }
  }
  let removedPatchFiles = 0;
  for (const { itemId, turnId } of completePatchReports.values()) {
    const earlier = projection?.earlierActivity.get(itemId) ?? [];
    removedPatchFiles += earlier.filter((row) => row.turnId === turnId && omittedPatchFile(row.entry, turnId, itemId)).length;
  }
  // The checkpoint orders undated prefix tools before the dated merge.
  // Without a timestamp they cannot be placed beside a projected activity.
  const datedPrefix: { entry: SubagentActivity; time: number }[] = [];
  for (const entry of prefixExtras) {
    const time = Date.parse(entry.timestamp ?? '');
    if (Number.isFinite(time)) datedPrefix.push({ entry, time });
    else transcript.activity.push(entry);
  }
  datedPrefix.sort((first, second) => first.time - second.time);
  let prefixIndex = 0;
  for (const [index, entry] of merged.entries()) {
    if (index === duplicate) continue;
    const projected = projectedActivity[index];
    if (omittedPatchFile(entry, projected.turnId, projected.itemId)) {
      removedPatchFiles += 1;
      continue;
    }
    const time = Date.parse(entry.timestamp ?? '');
    while (datedPrefix[prefixIndex]?.time < time) {
      transcript.activity.push(datedPrefix[prefixIndex++].entry);
    }
    // A terminal patch report can outlive the call row in JSONL. Apply its
    // failure only to still-pending projected files owned by that turn.
    const failure = projected.inProgress && entry.toolResult == null && subagentFilePath(entry) !== undefined
      ? projectedPatchFailures.get(JSON.stringify([projected.turnId, projected.itemId]))
      : undefined;
    transcript.activity.push(failure ? { ...entry, toolResult: failure } : entry);
  }
  transcript.activity = transcript.activity.concat(datedPrefix.slice(prefixIndex).map(({ entry }) => entry), suffixExtras);
  // A final item projected before the terminal event may be outside the
  // displayed tail, but the projection still counted it as activity.
  const removedAnswer = duplicate >= 0 || (turn?.status === 'completed' && pendingAnswer !== undefined);
  transcript.activityCount = (projection?.activityCount ?? 0)
    + prefixExtras.length + suffixExtras.length - Number(removedAnswer) - removedPatchFiles;
  return transcript;
}

/**
 * Translates one persisted Codex tool call into the canonical tool rows the
 * transcript renders. Most calls produce exactly one row; a patch produces one
 * per file it touched.
 *
 * Shared by the main thread and by subagent transcripts so a subagent's shell
 * command looks identical to the parent's.
 */
function translateCodexToolCall(
  payload: AnyRecord,
  callId: string,
): (SubagentActivity & { execPatchIndex?: number })[] {
  const name = readNonEmptyString(payload.name) ?? 'tool';
  const rawInput = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;

  if (name === 'exec') {
    const operations = parseCodexExecScript(rawInput);
    const rows: ReturnType<typeof translateCodexToolCall> = [];
    for (const [index, operation] of operations.entries()) {
      if (operation.kind === 'shell') {
        rows.push({
          kind: 'tool',
          toolId: callId,
          toolName: 'Bash',
          toolInput: { command: operation.command, description: operation.justification },
        });
      } else if (operation.kind === 'patch') {
        for (const change of parseCodexPatch(operation.patch)) {
          rows.push({
            kind: 'tool',
            toolId: callId,
            execPatchIndex: index,
            toolName: change.changeType === 'add' ? 'Write' : 'Edit',
            toolInput: {
              file_path: change.filePath,
              old_string: change.oldText,
              new_string: change.newText,
            },
          });
        }
      } else if (operation.kind === 'search') {
        rows.push({
          kind: 'tool',
          toolId: callId,
          toolName: 'WebSearch',
          toolInput: { query: operation.queries.join(' | ') },
        });
      }
    }
    if (rows.length > 0) {
      return rows;
    }
  }

  if (name === 'shell_command' || name === 'exec_command') {
    let command = '';
    try {
      const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
      command = String(args.command ?? args.cmd ?? '');
    } catch {
      command = String(rawInput ?? '');
    }
    return [{ kind: 'tool', toolId: callId, toolName: 'Bash', toolInput: { command } }];
  }

  if (name === 'apply_patch') {
    return parseCodexPatch(String(rawInput ?? '')).map((change) => ({
      kind: 'tool' as const,
      toolId: callId,
      toolName: change.changeType === 'add' ? 'Write' : 'Edit',
      toolInput: {
        file_path: change.filePath,
        old_string: change.oldText,
        new_string: change.newText,
      },
    }));
  }

  if (name === 'update_plan') {
    return [{ kind: 'tool', toolId: callId, toolName: 'TodoWrite', toolInput: readCodexPlanInput(rawInput) }];
  }

  return [{ kind: 'tool', toolId: callId, toolName: humanizeCodexToolName(name), toolInput: rawInput }];
}

/**
 * Converts Codex's `update_plan` steps into the todo shape Claude's
 * `TodoWrite` already uses, so one renderer covers both providers.
 */
function readCodexPlanInput(rawArguments: unknown): AnyRecord {
  try {
    const parsed = JSON.parse(String(rawArguments || '{}')) as AnyRecord;
    const steps = Array.isArray(parsed.plan) ? parsed.plan : [];
    return {
      todos: steps.map((step: AnyRecord) => ({
        content: typeof step?.step === 'string' ? step.step : String(step?.content ?? ''),
        status: typeof step?.status === 'string' ? step.status : 'pending',
      })),
    };
  } catch {
    return { todos: [] };
  }
}

function humanizeCodexToolName(toolName: string): string {
  return toolName
    .replace(/__/g, ' ')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

const CODEX_COLLABORATION_CONTROL_TOOLS = new Set([
  'followup_task',
  'interrupt_agent',
  'list_agents',
  'send_message',
  'wait_agent',
]);

// ─── Transcript reader ──────────────────────────────────────────────────────

/**
 * Reads one Codex rollout file and produces the compact per-message records
 * `normalizeHistoryEntry` turns into `NormalizedMessage`s.
 */
async function getCodexSessionMessages(
  sessionId: string,
  dependencies?: HistoryCacheDependencies,
): Promise<CodexHistoryResult> {
  const session = sessionsDb.getSessionById(sessionId);
  const sessionFilePath = session?.jsonl_path;

  if (!sessionFilePath) {
    dependencies?.skip();
    console.warn(`Codex session file not found for session ${sessionId}`);
    return { messages: [], total: 0, hasMore: false };
  }

  const messages: AnyRecord[] = [];
  let tokenUsage: AnyRecord | null = null;

  /** Call ids whose orchestration wrapper must never reach the transcript. */
  const ignoredToolCallIds = new Set<string>();
  /** Exec calls that own a shell row, so their output can be routed back. */
  const shellCallMessages = new Map<string, AnyRecord>();
  /**
   * File rows produced by each patch call, so the authoritative
   * `patch_apply_end` diffs can replace what was reconstructed from the call
   * input, and so every row gets exactly one result.
   */
  const patchGroups = new Map<string, {
    callId: string;
    rows: AnyRecord[];
    timestamp: string;
    success?: boolean;
    failure?: string;
  }>();
  /** Patch call awaiting its out-of-band `patch_apply_end` report. */
  let pendingPatchCallId: string | null = null;
  const execCallByCellId = new Map<string, string>();
  const waitCallToExecCall = new Map<string, string>();
  const pendingExecOutput = new Map<string, string>();
  const completedExecCalls = new Set<string>();
  /** Newest still-running exec call, for `write_stdin` polls that carry no cell id. */
  let runningExecCallId: string | null = null;

  const subagentsByCallId = new Map<string, CodexSubagentRecord>();
  let spawnSources: CodexSpawnSource[] = session.provider_session_id ? [{ threadId: session.provider_session_id }] : [];
  let nativeWorkingDirectory = session.project_path ?? '';
  const parentAnswers: CodexParentAnswer[] = [];
  const threadsWithForkLineage = new Set<string>();
  let legacyScope: string | undefined = session.provider_session_id ?? sessionId;
  let position = 0;
  const turns = createCodexTurnTracker();
  /** Turns whose prompt already carries the anchor, so only the first does. */
  const anchoredTurnIds = new Set<string>();
  /** Turns whose failure already has its row, so one failure is one row. */
  const failedTurnIds = new Set<string>();

  /** Emits a tool_result row unless the call already produced one. */
  const pushToolResult = (callId: string, timestamp: string, output: string, isError: boolean) => {
    if (completedExecCalls.has(callId)) {
      return;
    }
    completedExecCalls.add(callId);
    messages.push({ type: 'tool_result', timestamp, toolCallId: callId, output, isError });
  };

  for await (const { line, inheritedEndOrdinal } of readCodexRolloutLines(sessionFilePath, dependencies)) {
    position += 1;
    if (!line.trim()) {
      continue;
    }

    let entry: AnyRecord;
    try {
      entry = JSON.parse(line) as AnyRecord;
    } catch {
      continue;
    }

    const payload = readObjectRecord(entry.payload);
    if (!payload) {
      continue;
    }
    const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : new Date().toISOString();
    // Before the type-specific branches: a turn is opened and closed by rows
    // that produce no transcript entry of their own, and each of those
    // branches ends in a `continue`.
    turns.observe(entry.type, payload);

    if (entry.type === 'session_meta') {
      const threadId = readNonEmptyString(payload.id);
      // Referenced rollouts replay each ancestor's session_meta before its
      // inherited calls. Copied rollouts may need the original projection.
      // Only a root rollout provides the complete path history. A byte-bound
      // fork can replay that history, while a copied or resumed fork cannot
      // prove that an earlier spawn using the same path is visible.
      const hasForkLineage = payload.history_base != null || Boolean(payload.forked_from_id);
      if (hasForkLineage && threadId) threadsWithForkLineage.add(threadId);
      // Later metadata may omit the lineage when the same fork resumes.
      legacyScope = hasForkLineage || (threadId && threadsWithForkLineage.has(threadId))
        ? undefined : threadId ?? legacyScope;
      const copiedFrom = payload.history_base == null ? readNonEmptyString(payload.forked_from_id) : undefined;
      if (threadId) {
        const endOrdinal = inheritedEndOrdinal === undefined && threadId !== session.provider_session_id
          ? null : inheritedEndOrdinal;
        spawnSources = [{ threadId, endOrdinal }];
        if (copiedFrom && copiedFrom !== threadId) spawnSources.push({ threadId: copiedFrom, endOrdinal: null });
        const recordedCwd = readNonEmptyString(payload.cwd);
        if (threadId === session.provider_session_id && recordedCwd && path.isAbsolute(recordedCwd)) {
          nativeWorkingDirectory = recordedCwd;
        }
      }
    }

    // ── event_msg ──────────────────────────────────────────────────────────
    if (entry.type === 'event_msg') {
      if (payload.type === 'token_count' && payload.info) {
        const info = payload.info as AnyRecord;
        if (info.total_token_usage) {
          const usage = info.total_token_usage as AnyRecord;
          tokenUsage = { used: usage.total_tokens || 0, total: info.model_context_window || 200000 };
        }
        continue;
      }

      const completedItem = payload.type === 'item_completed' ? readObjectRecord(payload.item) : undefined;
      const spawn = payload.type === 'sub_agent_activity' ? payload
        : completedItem?.type === 'SubAgentActivity' ? completedItem : undefined;
      if (spawn?.kind === 'started') {
        const callId = readNonEmptyString(spawn.event_id ?? spawn.id);
        const subagent = callId ? subagentsByCallId.get(callId) : undefined;
        if (subagent) {
          subagent.agentThreadId = readNonEmptyString(spawn.agent_thread_id) ?? subagent.agentThreadId;
          subagent.agentPath = readNonEmptyString(spawn.agent_path) ?? subagent.agentPath;
          subagent.model = readNonEmptyString(spawn.model) ?? subagent.model;
          subagent.legacyDelivery = payload.type === 'sub_agent_activity';
        }
        continue;
      }

      // Codex reports patch results out of band. They carry the real unified
      // diffs, so they replace whatever was reconstructed from the call input.
      // Codex reports the applied patch out of band, and it is the only place
      // the real unified diffs appear. It always arrives before the call's own
      // output, so the rows reconstructed from the call input are rewritten
      // here rather than duplicated.
      if (payload.type === 'patch_apply_end') {
        const callId = readNonEmptyString(payload.call_id);
        if (!callId) {
          continue;
        }
        const changes = readPatchApplyChanges(payload.changes);
        // A patch applied from inside an `exec` script is reported under a
        // synthetic id that does not match the script's call id, so fall back
        // to the patch call that is still in flight.
        const group = patchGroups.get(callId)
          ?? (pendingPatchCallId ? patchGroups.get(pendingPatchCallId) : undefined);
        if (group) {
          rewritePatchRows(group.rows, changes, group.callId, messages);
          group.success = payload.success !== false;
          group.failure = String(payload.stderr || payload.stdout || '');
          pendingPatchCallId = null;
        } else if (changes.length > 0) {
          // A resumed thread can replay the result of a patch whose call is
          // not in this file; the rows still belong in the transcript.
          const rows = changes.map((change, index) =>
            fileChangeToToolMessage(change, timestamp, `${callId}#${index}`));
          rows.forEach((row) => messages.push(row));
          patchGroups.set(callId, {
            callId,
            rows,
            timestamp,
            success: payload.success !== false,
            failure: String(payload.stderr || payload.stdout || ''),
          });
        }
        continue;
      }

      // A turn that fails before the model answers (a model the account is
      // not offered, a rate limit, an expired sign-in) leaves no assistant
      // row. Codex records why: current CLIs on the closing `task_complete`,
      // older ones as an `error` event just before it. The live run shows the
      // error once; without this row a reloaded chat, and every API reader,
      // sees the prompt and then nothing.
      if (payload.type === 'error' || payload.type === 'task_complete') {
        const failure = readCodexTurnError(payload.type === 'error' ? payload.message : payload.error);
        if (failure) {
          const turnId = readNonEmptyString(payload.turn_id) ?? turns.getCurrentTurnId();
          if (!turnId || !failedTurnIds.has(turnId)) {
            if (turnId) {
              failedTurnIds.add(turnId);
            }
            messages.push({ type: 'turn_failed', timestamp, error: { message: failure } });
          }
        }
        continue;
      }

      if (payload.type === 'turn_aborted') {
        messages.push({
          type: 'status_note',
          timestamp,
          content: payload.reason === 'interrupted' ? 'Turn interrupted' : `Turn aborted (${String(payload.reason ?? 'unknown')})`,
        });
        continue;
      }

      if (payload.type === 'context_compacted') {
        messages.push({ type: 'status_note', timestamp, content: 'Context compacted' });
        continue;
      }

      // Paginated rollouts carry user prompts as `item_completed` /
      // `UserMessage`; wire `response_item` user rows are internal, not prompts.
      if (payload.type === 'item_completed') {
        const item = readObjectRecord(payload.item);
        if (item?.type === 'UserMessage') {
          const content = extractCodexTextContent(item.content);
          const images = extractCodexTypedUserImages(item.content);
          if (content.trim() || images?.length) {
            // Only the first prompt of a turn is anchored, matching the legacy
            // `user_message` branch below: a turn can hold several prompts and
            // the edit cut is per turn.
            const turnId = readNonEmptyString(payload.turn_id)
              ?? turns.getCurrentTurnId();
            const isFirstPromptOfTurn = Boolean(turnId) && !anchoredTurnIds.has(turnId as string);
            if (isFirstPromptOfTurn) {
              anchoredTurnIds.add(turnId as string);
            }
            const row: AnyRecord = {
              type: 'user',
              timestamp,
              message: { role: 'user', content },
              ...(images ? { images } : {}),
              ...(isFirstPromptOfTurn ? { turnId } : {}),
            };
            messages.push(row);
          }
        }
        continue;
      }

      if (isVisibleCodexUserMessage(payload)) {
        // Only the first prompt of a turn is anchored. A turn can hold more
        // than one — a follow-up queued while the turn was running is written
        // into it — and the cut is per turn, so anchoring the second would
        // quietly take the first with it when the user edited only the second.
        const turnId = turns.getCurrentTurnId();
        const isFirstPromptOfTurn = Boolean(turnId) && !anchoredTurnIds.has(turnId as string);
        if (isFirstPromptOfTurn) {
          anchoredTurnIds.add(turnId as string);
        }
        messages.push({
          type: 'user',
          timestamp,
          message: { role: 'user', content: payload.message },
          images: extractCodexUserImages(payload),
          ...(isFirstPromptOfTurn ? { turnId } : {}),
        });
      }
      continue;
    }

    if (entry.type !== 'response_item') {
      continue;
    }

    // ── response_item ──────────────────────────────────────────────────────
    if (payload.type === 'message' && payload.role === 'assistant') {
      const cited = readCodexMemoryCitations(extractCodexTextContent(payload.content));
      const textContent = cited.text;
      if (!textContent.trim()) {
        continue;
      }

      const proposedPlan = readCodexProposedPlan(textContent);
      if (proposedPlan) {
        const planCallId = readNonEmptyString(payload.id) ?? generateMessageId('codex-plan');
        messages.push({
          type: 'tool_use',
          timestamp,
          toolName: 'ExitPlanMode',
          toolInput: JSON.stringify({ plan: proposedPlan }),
          toolCallId: planCallId,
          memoryCitations: cited.memoryCitations,
        });
        messages.push({ type: 'tool_result', timestamp, toolCallId: planCallId, output: '' });
        continue;
      }

      messages.push({
        type: 'assistant',
        timestamp,
        message: { role: 'assistant', content: textContent },
        memoryCitations: cited.memoryCitations,
      });
      continue;
    }

    if (payload.type === 'reasoning') {
      const summaryText = Array.isArray(payload.summary)
        ? payload.summary.map((item: AnyRecord) => item?.text).filter(Boolean).join('\n')
        : '';
      if (summaryText.trim()) {
        messages.push({
          type: 'thinking',
          timestamp,
          message: { role: 'assistant', content: summaryText },
        });
      }
      continue;
    }

    if (payload.type === 'web_search_call') {
      const action = readObjectRecord(payload.action);
      const query = readNonEmptyString(action?.query as string | undefined);
      if (query) {
        const callId = readNonEmptyString(payload.id) ?? generateMessageId('codex-search');
        messages.push({
          type: 'tool_use',
          timestamp,
          toolName: 'WebSearch',
          toolInput: JSON.stringify({ query }),
          toolCallId: callId,
        });
      }
      continue;
    }

    if (payload.type === 'agent_message') {
      const agentMessage = parseCodexSubagentMessage(payload);
      if (!agentMessage || agentMessage.messageType !== 'FINAL_ANSWER' || !agentMessage.result) {
        continue;
      }

      const message: AnyRecord = {
        uuid: readNonEmptyString(payload.id) ?? generateMessageId('codex-subagent'),
        timestamp,
      };
      // Resolve the row after discovering the spawn paths. Reserve its place
      // now so the stable timestamp sort preserves the order of tied rows.
      messages.push(message);
      parentAnswers.push({
        author: agentMessage.author,
        output: agentMessage.result,
        message,
        legacyScope,
        position,
      });
      continue;
    }

    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const callId = readNonEmptyString(payload.call_id) ?? generateMessageId('codex-call');
      const name = readNonEmptyString(payload.name) ?? 'tool';
      const rawInput = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;

      if (name === 'spawn_agent') {
        let taskName = 'agent';
        let prompt: string | undefined;
        try {
          const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
          taskName = readNonEmptyString(args.task_name) || taskName;
          // `message` is an encrypted transport blob on collaboration spawns —
          // only surface it when it is readable prompt text.
          const message = readNonEmptyString(args.message);
          prompt = message && !/^gAAAAA/.test(message) ? message : undefined;
        } catch {
          // The activity event still supplies the canonical agent path.
        }

        const taskMessage: AnyRecord = {
          uuid: callId,
          type: 'tool_use',
          timestamp,
          toolName: 'Task',
          // No `subagent_type`: Codex has no agent presets, and naming the
          // provider there would render as "Codex / Codex" in the transcript.
          toolInput: JSON.stringify({
            description: humanizeCodexToolName(taskName),
            ...(prompt ? { prompt } : {}),
          }),
          toolCallId: callId,
        };
        messages.push(taskMessage);
        subagentsByCallId.set(callId, { toolCallId: callId, message: taskMessage, spawnSources, legacyScope, position });
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (name === 'wait') {
        try {
          const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
          const execCallId = execCallByCellId.get(String(args.cell_id || ''));
          if (execCallId) {
            waitCallToExecCall.set(callId, execCallId);
          }
        } catch {
          // Suppress the orchestration wait even when its payload is malformed.
        }
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (CODEX_COLLABORATION_CONTROL_TOOLS.has(name)) {
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (name === 'update_plan') {
        messages.push({
          type: 'tool_use',
          timestamp,
          toolName: 'TodoWrite',
          toolInput: JSON.stringify(readCodexPlanInput(rawInput)),
          toolCallId: callId,
        });
        continue;
      }

      if (name === 'exec') {
        const operations = parseCodexExecScript(rawInput);
        const shellCommands = operations.filter((operation) => operation.kind === 'shell');
        const stdinWrites = operations.filter((operation) => operation.kind === 'stdin');
        const patches = operations.filter((operation) => operation.kind === 'patch');
        const searches = operations.filter((operation) => operation.kind === 'search');
        const plans = operations.filter((operation) => operation.kind === 'plan');

        // A bare stdin poll continues whatever command is still running; it is
        // a continuation, not an action of its own.
        if (operations.length > 0 && shellCommands.length === 0 && stdinWrites.length > 0) {
          ignoredToolCallIds.add(callId);
          if (runningExecCallId) {
            waitCallToExecCall.set(callId, runningExecCallId);
          }
          continue;
        }

        if (operations.length === 0) {
          // An unrecognized wrapper is shown as-is rather than mislabelled as a
          // shell command, so a new Codex tool degrades to a readable code
          // block instead of a wrong one.
          const fallbackMessage: AnyRecord = {
            type: 'tool_use',
            timestamp,
            toolName: 'exec',
            toolInput: rawInput,
            toolCallId: callId,
          };
          messages.push(fallbackMessage);
          continue;
        }

        // The call has exactly one output, so whichever row represents the work
        // it did keeps the call id and receives that output. Extra rows get
        // suffixed ids and are resolved by their own bookkeeping.
        let outputOwnerAssigned = false;
        const nextRowId = () => {
          if (!outputOwnerAssigned) {
            outputOwnerAssigned = true;
            return callId;
          }
          return `${callId}~${messages.length}`;
        };

        if (shellCommands.length > 0) {
          const shellMessage: AnyRecord = {
            type: 'tool_use',
            timestamp,
            toolName: 'Bash',
            toolInput: JSON.stringify({
              command: shellCommands.map((operation) => operation.command).join('\n'),
              description: shellCommands.find((operation) => operation.justification)?.justification,
            }),
            toolCallId: nextRowId(),
          };
          messages.push(shellMessage);
          shellCallMessages.set(callId, shellMessage);
        }

        for (const search of searches) {
          messages.push({
            type: 'tool_use',
            timestamp,
            toolName: 'WebSearch',
            toolInput: JSON.stringify({ query: search.queries.join(' | ') }),
            toolCallId: nextRowId(),
          });
        }

        for (const plan of plans) {
          // The script's own result covers whatever else it did, so the plan
          // row is closed here — without one it would read as still running.
          const planCallId = nextRowId();
          messages.push({
            type: 'tool_use',
            timestamp,
            toolName: 'TodoWrite',
            toolInput: JSON.stringify({ todos: plan.todos }),
            toolCallId: planCallId,
          });
          messages.push({ type: 'tool_result', timestamp, toolCallId: planCallId, output: '' });
        }

        if (patches.length > 0) {
          const changes = patches.flatMap((patch) => parseCodexPatch(patch.patch));
          const rows = changes.map((change, index) =>
            fileChangeToToolMessage(change, timestamp, index === 0 ? nextRowId() : `${callId}#${index}`));
          rows.forEach((row) => messages.push(row));
          patchGroups.set(callId, { callId, rows, timestamp });
          pendingPatchCallId = callId;
        }

        if (!outputOwnerAssigned) {
          // Every recognized operation produced no row (an empty patch, say).
          // Nothing owns the output, so drop it rather than leaving it loose.
          ignoredToolCallIds.add(callId);
        }
        continue;
      }

      if (name === 'apply_patch') {
        const rows = parseCodexPatch(String(rawInput ?? ''))
          .map((change, index) => fileChangeToToolMessage(change, timestamp, `${callId}#${index}`));
        rows.forEach((row) => messages.push(row));
        patchGroups.set(callId, { callId, rows, timestamp });
        pendingPatchCallId = callId;
        // The call's own output is a bare `{}`; the per-file rows carry the result.
        ignoredToolCallIds.add(callId);
        continue;
      }

      if (name === 'shell_command' || name === 'exec_command') {
        let command = '';
        try {
          const args = JSON.parse(String(rawInput || '{}')) as AnyRecord;
          command = String(args.command ?? args.cmd ?? '');
        } catch {
          command = String(rawInput ?? '');
        }
        const shellMessage: AnyRecord = {
          type: 'tool_use',
          timestamp,
          toolName: 'Bash',
          toolInput: JSON.stringify({ command }),
          toolCallId: callId,
        };
        messages.push(shellMessage);
        shellCallMessages.set(callId, shellMessage);
        continue;
      }

      messages.push({
        type: 'tool_use',
        timestamp,
        toolName: name,
        toolInput: rawInput,
        toolCallId: callId,
      });
      continue;
    }

    if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const callId = readNonEmptyString(payload.call_id) ?? '';
      const rawOutput = extractCodexToolOutput(payload.output);

      // A wait / stdin poll delivers the tail of an earlier command's output.
      const continuedCallId = waitCallToExecCall.get(callId);
      if (continuedCallId) {
        const cleaned = readCodexStdinOutput(rawOutput) ?? cleanCodexShellOutput(rawOutput);
        const accumulated = `${pendingExecOutput.get(continuedCallId) || ''}${cleaned.output}`;
        pendingExecOutput.set(continuedCallId, accumulated);
        if (!cleaned.runningCellId) {
          if (runningExecCallId === continuedCallId) {
            runningExecCallId = null;
          }
          pushToolResult(
            continuedCallId,
            timestamp,
            accumulated,
            cleaned.exitCode !== undefined && cleaned.exitCode !== 0,
          );
        }
        continue;
      }

      const subagent = subagentsByCallId.get(callId);
      if (subagent) {
        try {
          const taskPath = readNonEmptyString((JSON.parse(rawOutput) as AnyRecord).task_name);
          if (taskPath && !subagent.agentPath) {
            subagent.agentPath = taskPath;
            subagent.legacyDelivery ??= true;
          }
        } catch {
          // The sub_agent_activity event normally supplies the path.
        }
        continue;
      }

      if (ignoredToolCallIds.has(callId)) {
        continue;
      }

      if (shellCallMessages.has(callId)) {
        const cleaned = cleanCodexShellOutput(rawOutput);
        if (cleaned.runningCellId) {
          execCallByCellId.set(cleaned.runningCellId, callId);
          pendingExecOutput.set(callId, cleaned.output);
          runningExecCallId = callId;
          continue;
        }
        const accumulated = `${pendingExecOutput.get(callId) || ''}${cleaned.output}`;
        pushToolResult(
          callId,
          timestamp,
          accumulated,
          cleaned.exitCode !== undefined && cleaned.exitCode !== 0,
        );
        continue;
      }

      pushToolResult(callId, timestamp, rawOutput, false);
    }
  }

  // Every file row needs a result or the UI shows it as still running. The
  // patch outcome is known only after `patch_apply_end` (which may never
  // arrive), so results are emitted once the whole file has been read.
  for (const group of patchGroups.values()) {
    const failed = group.success === false;
    for (const row of group.rows) {
      messages.push({
        type: 'tool_result',
        timestamp: group.timestamp,
        toolCallId: row.toolCallId,
        output: failed ? (group.failure || 'Patch failed') : '',
        isError: failed,
      });
    }
  }

  const retainedDatabases: Database.Database[] = [];
  try {
    const projected = session.provider_session_id && subagentsByCallId.size > 0
      ? await readProjectedSubagents(
        sessionFilePath, session.provider_session_id, nativeWorkingDirectory, subagentsByCallId, retainedDatabases, dependencies,
      )
      : new Map<string, CodexProjectedSubagent[]>();
    const selected = await attachCodexSubagentTranscripts(sessionFilePath, subagentsByCallId, projected, messages, dependencies);
    attachCodexParentAnswers(parentAnswers, subagentsByCallId, selected, messages);
  } finally {
    for (const database of retainedDatabases) database.close();
  }

  // A rollback is recorded after the turns it retires, so a prompt can be
  // anchored and then retired later in the same file. Its rows still render —
  // they are what the conversation looked like — but the turn is gone from the
  // thread, so the anchor goes with it and the message loses its pencil.
  for (const message of messages) {
    if (typeof message.turnId === 'string' && turns.isRolledBack(message.turnId)) {
      delete message.turnId;
    }
  }

  messages.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
  return { messages, tokenUsage: tokenUsage ?? undefined };
}

function attachCodexParentAnswers(
  answers: readonly CodexParentAnswer[],
  records: ReadonlyMap<string, CodexSubagentRecord>,
  projection: ReadonlyMap<string, CodexProjectedSubagent>,
  messages: AnyRecord[],
): void {
  const firstSpawnByPath = new Map<string, { record: CodexSubagentRecord; secondPosition: number }>();
  for (const record of records.values()) {
    const agentPath = projection.get(record.toolCallId)?.agentPath ?? record.agentPath;
    if (agentPath) {
      const first = firstSpawnByPath.get(agentPath);
      if (first) {
        if (record.position < first.record.position) {
          first.secondPosition = first.record.position;
          first.record = record;
        } else {
          first.secondPosition = Math.min(first.secondPosition, record.position);
        }
      } else {
        firstSpawnByPath.set(agentPath, { record, secondPosition: Infinity });
      }
    }
  }

  const orphanedPaths = new Set<string>();
  for (const answer of answers) {
    const firstSpawn = firstSpawnByPath.get(answer.author);
    const record = firstSpawn?.record;
    // The complete root history identifies the first spawn before path
    // reuse, including when both rows were inherited from that same root.
    if (firstSpawn && record?.legacyDelivery && record.position < answer.position
      && answer.position < firstSpawn.secondPosition && answer.legacyScope !== undefined
      && record.legacyScope === answer.legacyScope && !orphanedPaths.has(answer.author)) {
      record.message.subagent.status = 'completed';
      record.legacyDelivery = false;
      Object.assign(answer.message, {
        type: 'tool_result',
        toolCallId: record.toolCallId,
        output: answer.output,
      });
      continue;
    }
    // A path-only delivery cannot identify its child, even when its text
    // matches a prior delivery or the visible child's recorded outcome.
    if ((record && record.position < answer.position) || orphanedPaths.has(answer.author)) {
      Object.assign(answer.message, {
        type: 'assistant',
        message: { role: 'assistant', content: `${answer.author}\n\n${answer.output}` },
      });
      continue;
    }
    // A resumed session can contain an answer whose spawn is absent.
    const toolCallId = answer.message.uuid;
    const taskName = answer.author.split('/').filter(Boolean).pop() || 'agent';
    Object.assign(answer.message, {
      type: 'tool_use',
      toolName: 'Task',
      toolInput: JSON.stringify({ description: humanizeCodexToolName(taskName) }),
      toolCallId,
      subagent: { id: toolCallId, name: taskName, description: taskName, status: 'completed' },
    });
    messages.push({ type: 'tool_result', toolCallId, timestamp: answer.message.timestamp, output: answer.output });
    orphanedPaths.add(answer.author);
  }
}

/** Loads each spawned agent's own timeline and outcome onto its Task row. */
async function attachCodexSubagentTranscripts(
  parentFilePath: string,
  subagentsByCallId: ReadonlyMap<string, CodexSubagentRecord>,
  projected: ReadonlyMap<string, readonly CodexProjectedSubagent[]>,
  messages: AnyRecord[],
  dependencies?: HistoryCacheDependencies,
): Promise<ReadonlyMap<string, CodexProjectedSubagent>> {
  const selected = new Map<string, CodexProjectedSubagent>();
  const childThreadIds = new Set<string>();
  for (const record of subagentsByCallId.values()) {
    const id = projected.get(record.toolCallId)?.[0]?.threadId ?? record.agentThreadId;
    if (id) childThreadIds.add(id);
  }
  const rollouts = await findCodexRollouts(parentFilePath, childThreadIds, dependencies);
  for (const record of subagentsByCallId.values()) {
    let parsedInput: AnyRecord = {};
    try {
      parsedInput = JSON.parse(String(record.message.toolInput || '{}')) as AnyRecord;
    } catch {
      parsedInput = {};
    }

    const candidates = projected.get(record.toolCallId) ?? [];
    const childThreadId = candidates[0]?.threadId ?? record.agentThreadId;
    const rolloutPath = childThreadId ? rollouts.get(childThreadId) : undefined;
    let size: number | undefined;
    if (rolloutPath) {
      await dependencies?.watch(rolloutPath);
      if (candidates.some((candidate) => candidate.rolloutOffset !== undefined)) {
        size = await fsp.stat(rolloutPath).then((stat) => stat.size, () => {
          dependencies?.skip();
          return undefined;
        });
      }
    }
    let history: CodexProjectedSubagent | undefined;
    for (const candidate of candidates) {
      const offset = candidate.rolloutOffset;
      // An empty rollout offers no evidence to replace the projection. A
      // nonempty replacement cannot be covered by a checkpoint beyond EOF.
      if (size !== undefined && size > 0 && offset !== undefined && offset > size) continue;
      const previousOffset = history?.rolloutOffset;
      if (!history || (offset === undefined
        ? previousOffset === undefined && !history.turn && candidate.turn
        : previousOffset === undefined || offset > previousOffset)) {
        history = candidate;
      }
    }
    if (history) selected.set(record.toolCallId, history);
    const transcript = rolloutPath
      ? await readCodexSubagentTranscript(rolloutPath, history, size, dependencies).catch(() => {
        dependencies?.skip();
        return undefined;
      })
      : undefined;
    if (transcript?.agentPath && !record.agentPath?.startsWith('/')) {
      record.agentPath = transcript.agentPath;
    }
    const turn = transcript?.turn ?? history?.turn;
    record.legacyDelivery = Boolean(record.legacyDelivery && !turn && history?.rolloutOffset === undefined);
    const agentName = (history?.agentPath ?? record.agentPath)?.split('/').filter(Boolean).pop();
    const rolloutName = transcript?.agentPath?.split('/').filter(Boolean).pop();
    const subagent: SubagentInfo = {
      id: childThreadId ?? record.toolCallId,
      name: transcript?.nickname ?? rolloutName ?? agentName,
      description: readNonEmptyString(parsedInput.description) ?? agentName,
      status: turn?.status ?? 'running',
      model: history?.model ?? transcript?.model ?? record.model,
    };

    if (transcript && (transcript.activity.length > 0 || history?.activityCount)) {
      record.message.subagentTools = transcript.activity
        .slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES)
        .map(truncateSubagentActivity);
      subagent.activityCount = transcript.activityCount;
    } else if (history?.turn || history?.activityCount) {
      record.message.subagentTools = history.activity.slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES).map(({ entry }) => entry);
      subagent.activityCount = history.activityCount;
    }

    const failed = turn?.status === 'failed';
    if (turn?.outcome || failed) {
      messages.push({
        type: 'tool_result',
        timestamp: record.message.timestamp,
        toolCallId: record.toolCallId,
        output: turn?.outcome ?? '',
        isError: failed,
      });
    }

    record.message.subagent = subagent;
  }
  return selected;
}

/** The provider registry uses this reader for session history and message edits. */
export class CodexSessionsProvider implements IProviderSessions {
  /**
   * Resolves the last turn to keep when the turn `anchorId` names is replaced.
   *
   * `thread/fork`'s `lastTurnId` is inclusive of the turn it names, which is
   * the same thing this contract's `resumeThroughId` means, so the answer is
   * simply the turn before the edited one. Editing the first prompt leaves
   * nothing to keep, and `null` is how that is reported.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    if (!jsonlPath || !session?.provider_session_id) {
      return { found: false, resumeThroughId: null };
    }

    const liveTurnIds = await readCodexLiveTurnIds(jsonlPath);
    const anchorIndex = liveTurnIds.indexOf(anchorId);
    if (anchorIndex < 0) {
      return { found: false, resumeThroughId: null };
    }

    return {
      found: true,
      resumeThroughId: anchorIndex === 0 ? null : liveTurnIds[anchorIndex - 1],
    };
  }

  /**
   * Branches the conversation at `keepThroughId` and moves the session onto
   * the branch.
   *
   * Codex threads are append-only — the SDK resumes one at its tip and nothing
   * shortens it — so rewinding means copying the part being kept into a new
   * thread. The pre-edit thread stays on disk in full and is recorded as
   * superseded so the session indexer does not hand it back later.
   */
  async rewindSession(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    const supersededThreadId = session?.provider_session_id;
    if (!session || !supersededThreadId) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'EDIT_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    // Nothing of the conversation survives an edit to its first prompt, and
    // there is no such thing as a fork of no turns, so the session is simply
    // detached and the next run opens a new thread.
    if (keepThroughId === null) {
      sessionsDb.markProviderSessionSuperseded({
        providerSessionId: supersededThreadId,
        provider: PROVIDER,
        sessionId,
        jsonlPath: session.jsonl_path ?? null,
      });
      sessionsDb.detachProviderSession(sessionId);
      return;
    }

    const fork = await codexAppServer.forkThread({
      threadId: supersededThreadId,
      lastTurnId: keepThroughId,
      cwd: session.project_path ?? '',
    });

    sessionsDb.markProviderSessionSuperseded({
      providerSessionId: supersededThreadId,
      provider: PROVIDER,
      sessionId,
      jsonlPath: session.jsonl_path ?? null,
    });
    sessionsDb.repointSessionToProviderSession(sessionId, {
      providerSessionId: fork.threadId,
      jsonlPath: fork.path,
    });
  }

  /**
   * Normalizes a persisted Codex JSONL entry.
   *
   * Live Codex SDK events are transformed before they reach normalizeMessage(),
   * while history entries already use the compact message/tool shape produced
   * by getCodexSessionMessages().
   */
  private normalizeHistoryEntry(raw: AnyRecord, sessionId: string | null): NormalizedMessage[] {
    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('codex');

    if (raw.type === 'status_note' && typeof raw.content === 'string') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'task_notification',
        summary: raw.content,
        status: 'info',
      })];
    }

    // Same row the live run sends for a failed turn, so a reload shows it too.
    if (raw.type === 'turn_failed') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'error',
        content: raw.error?.message || 'Turn failed',
      })];
    }

    if (raw.type === 'thinking' || raw.isReasoning) {
      const thinkingContent = typeof raw.message?.content === 'string' ? raw.message.content : '';
      if (!thinkingContent.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'thinking',
        content: thinkingContent,
      })];
    }

    if (raw.message?.role === 'user') {
      const content = typeof raw.message.content === 'string'
        ? raw.message.content
        : Array.isArray(raw.message.content)
          ? raw.message.content
            .map((part: string | AnyRecord) => typeof part === 'string' ? part : part?.text || '')
            .filter(Boolean)
            .join('\n')
          : String(raw.message.content || '');
      const parsedFiles = parseFilesInputTag(content);
      const rawImages = Array.isArray(raw.images) && raw.images.length > 0 ? raw.images : undefined;
      const files = parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined;
      if (!parsedFiles.text.trim() && !rawImages && !files) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'user',
        content: parsedFiles.text,
        images: rawImages,
        files,
        // The enclosing turn, when the reader could name one. `baseId` is not
        // usable for this: Codex rows carry no id, so it is synthesized per
        // read and would address a different message every time.
        transcriptAnchorId: readNonEmptyString(raw.turnId),
      })];
    }

    if (raw.message?.role === 'assistant') {
      const content = typeof raw.message.content === 'string'
        ? raw.message.content
        : Array.isArray(raw.message.content)
          ? raw.message.content
            .map((part: string | AnyRecord) => typeof part === 'string' ? part : part?.text || '')
            .filter(Boolean)
            .join('\n')
          : '';
      if (!content.trim()) {
        return [];
      }
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'text',
        role: 'assistant',
        content,
        memoryCitations: raw.memoryCitations,
      })];
    }

    if (raw.type === 'tool_use' || raw.toolName) {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: raw.toolName || 'Unknown',
        toolInput: raw.toolInput,
        toolId: raw.toolCallId || baseId,
        subagentTools: raw.subagentTools,
        subagent: raw.subagent,
        memoryCitations: raw.memoryCitations,
      })];
    }

    if (raw.type === 'tool_result') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: raw.toolCallId || '',
        content: raw.output || '',
        isError: Boolean(raw.isError),
      })];
    }

    return [];
  }

  /**
   * Normalizes either a Codex history entry or a transformed live SDK event.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    if (raw.message?.role) {
      return this.normalizeHistoryEntry(raw, sessionId);
    }

    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('codex');

    if (raw.type === 'item') {
      // Live items carry a stable SDK id, so an in-progress row and its later
      // completion collapse onto the same transcript entry instead of stacking.
      const itemId = readNonEmptyString(raw.itemId as string | undefined) ?? baseId;

      switch (raw.itemType) {
        case 'agent_message': {
          const cited = readCodexMemoryCitations(String(raw.message?.content || ''));
          const text = cited.text;
          const proposedPlan = readCodexProposedPlan(text);
          if (proposedPlan) {
            // Same unification as history: a proposed plan is a plan card, not
            // an assistant paragraph that happens to start with a tag.
            return [createNormalizedMessage({
              id: itemId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: 'ExitPlanMode',
              toolInput: { plan: proposedPlan },
              toolId: itemId,
              memoryCitations: cited.memoryCitations,
            })];
          }
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'assistant',
            content: text,
            memoryCitations: cited.memoryCitations,
          })];
        }
        case 'reasoning':
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'thinking',
            content: raw.message?.content || '',
          })];
        case 'command_execution': {
          const toolUse = createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'Bash',
            toolInput: { command: raw.command },
            toolId: itemId,
            status: raw.status,
          });
          const partialOutput = typeof raw.output === 'string' ? raw.output : '';
          if (raw.status === 'in_progress' && !partialOutput) {
            return [toolUse];
          }
          // The SDK reports a command's output on the item itself; the UI reads
          // tool output from a paired result, so one is emitted here. Emitting
          // it while the command is still running is what lets its output
          // stream into the row instead of appearing only at the end.
          return [toolUse, createNormalizedMessage({
            id: `${itemId}_result`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId: itemId,
            content: partialOutput,
            isError: raw.status === 'failed' || (typeof raw.exitCode === 'number' && raw.exitCode !== 0),
          })];
        }
        case 'file_change': {
          // One row per file so each change gets the same diff view as an Edit.
          const changes = Array.isArray(raw.changes) ? raw.changes : [];
          return changes.map((change: AnyRecord, index: number) => createNormalizedMessage({
            id: `${itemId}_${index}`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: change?.kind === 'add' ? 'Write' : 'Edit',
            toolInput: { file_path: change?.path, old_string: '', new_string: '' },
            toolId: `${itemId}_${index}`,
            status: raw.status,
          }));
        }
        case 'mcp_tool_call': {
          const toolName = raw.server ? `mcp__${String(raw.server)}__${String(raw.tool ?? 'tool')}` : String(raw.tool || 'MCP');
          const toolUse = createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName,
            toolInput: raw.arguments,
            toolId: itemId,
            status: raw.status,
          });
          if (raw.status === 'in_progress') {
            return [toolUse];
          }
          return [toolUse, createNormalizedMessage({
            id: `${itemId}_result`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_result',
            toolId: itemId,
            content: raw.error
              ? String((raw.error as AnyRecord)?.message ?? raw.error)
              : JSON.stringify(raw.result ?? ''),
            isError: Boolean(raw.error) || raw.status === 'failed',
          })];
        }
        case 'web_search':
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'WebSearch',
            toolInput: { query: raw.query },
            toolId: itemId,
          })];
        case 'todo_list':
          // Codex's live plan uses `{text, completed}`; Claude's TodoWrite uses
          // `{content, status}`. Normalizing here means one renderer, not two.
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: 'TodoWrite',
            toolInput: {
              todos: (Array.isArray(raw.items) ? raw.items : []).map((item: AnyRecord) => ({
                content: String(item?.text ?? ''),
                status: item?.completed ? 'completed' : 'pending',
              })),
            },
            toolId: itemId,
          })];
        case 'error':
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'error',
            content: raw.message?.content || 'Unknown error',
          })];
        default:
          return [createNormalizedMessage({
            id: itemId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'tool_use',
            toolName: raw.itemType || 'Unknown',
            toolInput: raw.item || raw,
            toolId: itemId,
          })];
      }
    }

    if (raw.type === 'turn_complete') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'complete',
      })];
    }
    if (raw.type === 'turn_failed') {
      return [createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'error',
        content: raw.error?.message || 'Turn failed',
      })];
    }

    return [];
  }

  /**
   * Loads Codex JSONL history and keeps token usage metadata when the
   * transcript reported it.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;

    let result: CodexHistoryResult;
    try {
      result = await getCodexSessionMessages(sessionId, options.historyDependencies);
    } catch (error) {
      options.historyDependencies?.skip();
      // A broken inherited snapshot must not masquerade as an empty thread.
      if (error instanceof AppError && error.code.startsWith('CODEX_HISTORY_SOURCE_')) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[CodexProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    const normalized: NormalizedMessage[] = [];
    for (const raw of result.messages) {
      normalized.push(...this.normalizeHistoryEntry(raw, sessionId));
    }

    const toolResultMap = new Map<string, NormalizedMessage>();
    for (const msg of normalized) {
      if (msg.kind === 'tool_result' && msg.toolId) {
        toolResultMap.set(msg.toolId, msg);
      }
    }
    for (const msg of normalized) {
      if (msg.kind === 'tool_use' && msg.toolId && toolResultMap.has(msg.toolId)) {
        const toolResult = toolResultMap.get(msg.toolId);
        if (toolResult) {
          msg.toolResult = { content: toolResult.content, isError: toolResult.isError };
        }
      }
    }

    // Everything the transcript draws, and nothing else — so a page of N rows
    // is N rows the user sees, and `total` counts the same thing.
    const transcript = prepareTranscriptMessages(normalized);
    const total = transcript.length;
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(transcript, normalizedLimit, normalizedOffset);

    return {
      messages: page,
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      tokenUsage: result.tokenUsage,
    };
  }
}
