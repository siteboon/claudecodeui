import { randomUUID } from 'node:crypto';

import type { GitForge } from '@/shared/types.js';

export type PendingCloneRequest = {
  workspacePath: string;
  repositoryUrl: string;
  forge: GitForge | null;
  tokenId: number | null;
  newToken: string | null;
};

export type PendingCloneRequests = {
  add: (userId: number | string, request: PendingCloneRequest) => string;
  claim: (cloneId: string, userId: number | string) => PendingCloneRequest | null;
};

type PendingCloneEntry = {
  userId: number | string;
  request: PendingCloneRequest;
  expiry: NodeJS.Timeout;
};

/**
 * The fields that make a request body a clone request: the current names,
 * shared by GitHub and Forgejo, and the GitHub-only ones earlier clients send.
 * `forge` is not one of them: on its own it clones nothing.
 */
const CLONE_REQUEST_FIELDS = [
  'repositoryUrl',
  'tokenId',
  'newToken',
  'githubUrl',
  'githubTokenId',
  'newGithubToken',
] as const;

/**
 * Whether a request body asks for a repository to be cloned, under any name
 * the clone route reads.
 *
 * Used by the create-project route, which only registers a path: a body that
 * carries clone fields is refused there and pointed at `/api/projects/clone`,
 * rather than answered with an empty project where a checkout was expected.
 */
export function carriesCloneRequestFields(requestBody: Record<string, unknown>): boolean {
  return CLONE_REQUEST_FIELDS.some((field) => Boolean(requestBody[field]));
}

/**
 * Holds clone requests between the POST that submits them and the EventSource
 * GET that runs them. The browser's EventSource can only issue a bare GET, so
 * whatever it needs has to travel in the URL — and a URL is written to access
 * logs, proxy logs and browser history. The token therefore arrives in a POST
 * body and waits here, and the GET carries nothing but the opaque id.
 *
 * Every entry is bound to the user who posted it, is handed out once, and is
 * dropped after `ttlMs` whether or not it was claimed.
 */
export function createPendingCloneRequests(ttlMs: number): PendingCloneRequests {
  const pending = new Map<string, PendingCloneEntry>();

  return {
    add(userId, request) {
      const cloneId = randomUUID();
      const expiry = setTimeout(() => {
        pending.delete(cloneId);
      }, ttlMs);
      // An abandoned request must not keep the process alive on shutdown.
      expiry.unref();
      pending.set(cloneId, { userId, request, expiry });
      return cloneId;
    },
    claim(cloneId, userId) {
      const entry = pending.get(cloneId);
      if (!entry || entry.userId !== userId) {
        return null;
      }

      clearTimeout(entry.expiry);
      pending.delete(cloneId);
      return entry.request;
    },
  };
}
