import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { buildClaudeSdkEnv } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import { readObjectRecord, readOptionalString } from '@/shared/utils.js';

/**
 * Reads the data behind Claude Code's `/usage` (plan, 5-hour and weekly
 * windows, extra usage) through the Agent SDK, so the CLI itself reads and
 * renews the `claude /login` token and calls Anthropic. This server never
 * reads the login's credentials.
 *
 * The session is started with a prompt stream that never yields, so no model
 * request is made; the usage control request is answered by the CLI on its
 * own. Settings and MCP config are ignored so it does not start the user's
 * MCP servers just to answer this. The one setting the login can depend on, a
 * `CLAUDE_CODE_OAUTH_TOKEN` in the settings.json env block (which the auth
 * check accepts), is passed on to the CLI as an env var instead.
 *
 * The SDK marks the method experimental and says its name will change when it
 * is stabilized, so it is looked up by name pattern rather than called
 * directly, and its absence is reported as `unsupported`.
 */

const READ_TIMEOUT_MS = 20_000;
const KNOWN_METHODS = ['getUsage', 'usage', 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'];

type UsageMethod = (options?: { skipBehaviors?: boolean }) => Promise<unknown>;

type QueryLike = {
  close?: () => void;
  [key: string]: unknown;
};

type CreateQuery = (input: { prompt: AsyncIterable<never>; options: Record<string, unknown> }) => QueryLike;

export class ClaudeUsageUnsupportedError extends Error {}

/** The usage method on a query object, under its current or any earlier/later name. */
export function findUsageMethod(instance: QueryLike): UsageMethod | null {
  for (const name of KNOWN_METHODS) {
    if (typeof instance[name] === 'function') return (instance[name] as UsageMethod).bind(instance);
  }
  let proto: object | null = Object.getPrototypeOf(instance);
  while (proto && proto !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (/^(get)?usage/i.test(name) && typeof instance[name] === 'function') {
        return (instance[name] as UsageMethod).bind(instance);
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

/**
 * The `CLAUDE_CODE_OAUTH_TOKEN` in `~/.claude/settings.json`'s env block, if
 * any. The CLI would apply it itself with user settings on; they are off here.
 */
async function readSettingsOAuthToken(homeDirectory: string): Promise<string | null> {
  try {
    const content = await readFile(path.join(homeDirectory, '.claude', 'settings.json'), 'utf8');
    const settingsEnv = readObjectRecord(readObjectRecord(JSON.parse(content))?.env);
    return readOptionalString(settingsEnv?.CLAUDE_CODE_OAUTH_TOKEN)?.trim() || null;
  } catch {
    return null;
  }
}

/** Used by the provider usage service to read Claude's `/usage` data. */
export async function readClaudeUsageViaSdk(
  createQuery: CreateQuery = query as unknown as CreateQuery,
  homeDirectory: string = os.homedir(),
): Promise<unknown> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Ends without a message once released; until then the CLI sits idle.
  const prompt: AsyncIterable<never> = {
    [Symbol.asyncIterator]: () => ({
      next: () => held.then(() => ({ done: true as const, value: undefined as never })),
    }),
  };

  const env = buildClaudeSdkEnv();
  if (!env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    const settingsToken = await readSettingsOAuthToken(homeDirectory);
    if (settingsToken) env.CLAUDE_CODE_OAUTH_TOKEN = settingsToken;
  }

  const abortController = new AbortController();
  const options: Record<string, unknown> = {
    persistSession: false,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    cwd: os.tmpdir(),
    env,
    abortController,
  };
  const executable = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (executable) options.pathToClaudeCodeExecutable = executable;

  const instance = createQuery({ prompt, options });
  let timer: NodeJS.Timeout | undefined;
  try {
    const method = findUsageMethod(instance);
    if (!method) throw new ClaudeUsageUnsupportedError('This Claude Agent SDK has no usage method.');
    return await Promise.race([
      method({ skipBehaviors: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Claude did not report usage within ${READ_TIMEOUT_MS / 1000}s`)), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    release();
    abortController.abort();
    try {
      instance.close?.();
    } catch {
      // Already gone.
    }
  }
}
