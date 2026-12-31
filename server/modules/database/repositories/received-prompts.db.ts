import { getConnection } from '@/modules/database/connection.js';

/**
 * How long a prompt's id is remembered. A browser sends an unconfirmed prompt
 * again whenever it wakes up, for as long as its tab stays open.
 */
const RETENTION = '-30 days';

/** Why a prompt was not run, as it was told to the client that sent it. */
export type PromptRefusal = {
  code: string;
  error: string;
  sessionId: string | null;
};

/**
 * The prompts that arrived over the chat socket, by sender and request id.
 *
 * In the database and not in memory: the server can restart, or a hosted
 * environment go to sleep, between running a prompt and the browser that never
 * got the receipt sending it again. It would then run twice.
 */
export const receivedPromptsDb = {
  /** Records an arrival. Returns false when the prompt had arrived before. */
  record(userId: string, requestId: string): boolean {
    const db = getConnection();
    const { changes } = db.prepare(
      'INSERT OR IGNORE INTO received_prompts (user_id, request_id) VALUES (?, ?)'
    ).run(userId, requestId);
    if (changes > 0) {
      db.prepare(`DELETE FROM received_prompts WHERE received_at < datetime('now', ?)`).run(RETENTION);
    }
    return changes > 0;
  },

  /** Remembers that a recorded prompt was refused, to say so again if it comes back. */
  recordRefusal(userId: string, requestId: string, refusal: PromptRefusal): void {
    getConnection().prepare(
      'UPDATE received_prompts SET refusal = ? WHERE user_id = ? AND request_id = ?'
    ).run(JSON.stringify(refusal), userId, requestId);
  },

  getRefusal(userId: string, requestId: string): PromptRefusal | null {
    const row = getConnection().prepare(
      'SELECT refusal FROM received_prompts WHERE user_id = ? AND request_id = ?'
    ).get(userId, requestId) as { refusal: string | null } | undefined;
    return row?.refusal ? JSON.parse(row.refusal) as PromptRefusal : null;
  },
};
