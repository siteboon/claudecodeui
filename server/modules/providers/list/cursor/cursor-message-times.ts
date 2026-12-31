import crypto from 'node:crypto';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sanitizeLeafDirectoryName } from '@/shared/utils.js';

/**
 * Cursor stores no time with a message, but the chat needs one: it tells which
 * turn a message belongs to by comparing times, and so recognises a saved reply
 * as the one it already shows. Saved messages are therefore timed from the start
 * of the turn that wrote them. Rows are only ever added to Cursor's store, so the
 * last row before a turn is where that turn's messages begin.
 *
 * Kept in memory, because only a turn that is still on screen needs it. Turns from
 * before a restart, or from a terminal, are timed from the turn CloudCLI knows
 * before them, or else from the creation of the store.
 */
type CursorTurn = { startedAt: number; lastRowidBefore: number };

/** The latest turn comes first. */
const turnsByStore = new Map<string, CursorTurn[]>();

/** Finds the SQLite file Cursor keeps a chat in. Used by the Cursor history reader. */
export function resolveCursorStorePath(chatId: string, projectPath: string): string {
  const projectFolder = crypto.createHash('md5').update(projectPath || process.cwd()).digest('hex');
  const chatsPath = path.resolve(os.homedir(), '.cursor', 'chats', projectFolder);
  const storePath = path.resolve(chatsPath, sanitizeLeafDirectoryName(chatId, 'cursor session id'), 'store.db');
  const relativeStorePath = path.relative(chatsPath, storePath);
  if (relativeStorePath.startsWith('..') || path.isAbsolute(relativeStorePath)) {
    throw new Error(`Invalid cursor session path for "${chatId}".`);
  }
  return storePath;
}

async function readLastRowid(storePath: string): Promise<number> {
  // Imported here, as in the history reader, so that a machine without it can still chat.
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(storePath, { readonly: true, fileMustExist: true });
  try {
    return db.prepare<[], { last: number | null }>('SELECT max(rowid) AS last FROM blobs').get()?.last ?? 0;
  } finally {
    db.close();
  }
}

function addTurn(chatId: string, projectPath: string, turn: CursorTurn): void {
  const storePath = resolveCursorStorePath(chatId, projectPath);
  turnsByStore.set(storePath, [turn, ...(turnsByStore.get(storePath) ?? [])]);
}

/**
 * Notes the first turn of a chat Cursor has just created. Used by the Cursor
 * runtime once Cursor has named the chat, which may be after it saved the prompt.
 */
export function noteNewCursorChat(chatId: string, projectPath: string, startedAt: number): void {
  try {
    addTurn(chatId, projectPath, { startedAt, lastRowidBefore: 0 });
  } catch (error) {
    console.warn('[Cursor] Could not note the start of a chat:', error);
  }
}

/**
 * Notes a further turn in an existing chat. Used by the Cursor runtime, which has
 * to wait for it before starting Cursor. Never throws: a turn runs without it.
 */
export async function noteResumedCursorChat(chatId: string, projectPath: string, startedAt: number): Promise<void> {
  try {
    const lastRowidBefore = await readLastRowid(resolveCursorStorePath(chatId, projectPath));
    addTurn(chatId, projectPath, { startedAt, lastRowidBefore });
  } catch (error) {
    console.warn('[Cursor] Could not note the start of a turn:', error);
  }
}

/**
 * Gives each saved message, in conversation order, a time that stays the same on
 * every read. Used by the Cursor history reader.
 */
export async function timeCursorMessages<Message extends { rowid: number }>(
  storePath: string,
  messages: Message[],
): Promise<(Message & { timestamp: string })[]> {
  const turns = turnsByStore.get(storePath) ?? [];
  const { birthtimeMs, mtimeMs } = await stat(storePath);
  // Not every file system records when a file was created.
  const createdAt = Math.floor(birthtimeMs || mtimeMs);

  let previous = 0;
  return messages.map((message) => {
    const turn = turns.find(({ lastRowidBefore }) => message.rowid > lastRowidBefore);
    previous = Math.max(turn?.startedAt ?? createdAt, previous + 1);
    return { ...message, timestamp: new Date(previous).toISOString() };
  });
}
