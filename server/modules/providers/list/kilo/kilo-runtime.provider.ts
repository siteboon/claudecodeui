/**
 * Kilo SDK Integration
 * ========================
 *
 * Runs Kilo chat turns through the official `@kilocode/sdk`.
 *
 * Every turn gets its own `kilo serve`, started with the SDK's
 * `createKiloServer` and stopped when the turn ends. The SDK client then
 * creates or resumes the session, sends the prompt, follows the server's event
 * stream and answers the two requests Kilo makes of its user while a turn
 * runs:
 *
 * - `permission.asked` — a tool call the user's permission rules mark `ask`
 *   (for example reading an uploaded attachment, which lives outside the
 *   project). It reaches the chat as a `permission_request`, and the chat's
 *   decision goes back as Kilo's `once`, `always` or `reject`.
 * - `question.asked` — the agent's `question` tool. It reaches the chat as an
 *   AskUserQuestion prompt; the picked labels go back as the answers, and
 *   Dismiss rejects the question.
 *
 * A server per turn, rather than one shared server, is deliberate: Kilo
 * reads its config, credentials and MCP servers when a project is first opened
 * and does not notice later edits, so a long-lived server would keep running
 * with whatever was configured when it started. A fresh server per turn picks
 * up the current config exactly like the `kilo run` process it replaces.
 * The server is private to its turn, so every request it raises is the turn's.
 *
 * ## Usage
 *
 * - kiloRuntime.run(command, options, writer, context) - Run one turn
 * - kiloRuntime.abort(sessionId) - Stop the turn running for a session
 * - kiloRuntime.permissions - Answer or list the prompts a turn is waiting on
 */

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { mkdtemp, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { createKiloClient, createKiloServer } from '@kilocode/sdk/v2';
import type {
  Config as KiloConfig,
  Event as KiloEvent,
  KiloClient,
  Part as KiloPart,
  PermissionRequest as KiloPermissionRequest,
  PermissionRuleset as KiloPermissionRuleset,
  QuestionRequest as KiloQuestionRequest,
} from '@kilocode/sdk/v2';

import {
  appendFilesInputTag,
  appendImagesInputTag,
  normalizeAttachmentDescriptors,
} from '@/shared/image-attachments.js';
import {
  createNotificationEvent,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  getKiloDatabasePath,
  readObjectRecord,
  SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
  SIDE_QUESTION_ANSWER_SEPARATOR,
  stripJsonComments,
  stripTrailingCommas,
} from '@/shared/utils.js';
import type {
  AnyRecord,
  ProviderModelsDefinition,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';

import { resolveKiloCli } from './kilo-cli.js';
import { kiloSideQuestionForks } from './kilo-side-question-forks.js';

// The notifications module is still JavaScript, and its defaults (`dedupeKey = null`,
// `sessionId = null`) infer as the only accepted types; these state the shapes
// callers really pass.
const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;
const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

const PROVIDER = 'kilo';

const NOT_INSTALLED_MESSAGE = 'Kilo CLI is not installed. Install it from https://kilo.ai/docs/code-with-ai/platforms/cli/';

/**
 * First Kilo release the runtime is verified against (7.10.0, the version
 * `/global/health` reports): `permission.asked` answered on the global
 * `/permission/{requestID}/reply` route and questions answered with one label
 * list per question. An older server would wait forever for a reply the
 * runtime cannot give, so it is refused up front instead.
 */
const MIN_KILO_VERSION = '7.10.0';

/**
 * How long `kilo serve` may take to print its address. The SDK's own
 * default is 5 s, which a first start (database migration, plugin install) or a
 * busy machine can exceed.
 */
const SERVER_START_TIMEOUT_MS = 60_000;

/**
 * How long the event stream may take to confirm it is connected. The first
 * request for a project waits while Kilo opens it (config, plugins, MCP
 * servers), which a project with slow plugins can stretch well past a few
 * seconds, so it gets the same budget as the server start.
 */
const EVENT_STREAM_CONNECT_TIMEOUT_MS = SERVER_START_TIMEOUT_MS;

/**
 * Names, in each turn server's environment, the CloudCLI process that started
 * it, so a later CloudCLI can tell the servers of a process that died without
 * stopping them.
 */
const OWNER_PID_ENV = 'CLOUDCLI_KILO_OWNER_PID';

/** How long stopping a turn waits for Kilo's session abort before stopping the server anyway. */
const SESSION_ABORT_TIMEOUT_MS = 5_000;
/** Budget for a side question's fork cleanup, so dismissal always reaches server.close(). */
const SIDE_QUESTION_CLEANUP_TIMEOUT_MS = SESSION_ABORT_TIMEOUT_MS;

const readTimeoutFromEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

/**
 * Unanswered permission prompts are rejected after this long (0 waits), the
 * same default the Claude runtime uses, so a run nobody watches does not hold
 * its server forever.
 */
const TOOL_APPROVAL_TIMEOUT_MS = readTimeoutFromEnv('KILO_TOOL_APPROVAL_TIMEOUT_MS', 55_000);

/**
 * Unanswered questions are dismissed after this long (0 waits). Longer than
 * for permissions: a question usually needs thought, not just a yes or no.
 */
const QUESTION_TIMEOUT_MS = readTimeoutFromEnv('KILO_QUESTION_TIMEOUT_MS', 30 * 60_000);

/**
 * Upper bound on how many chats keep their "Always allow" approvals in memory.
 * The least recently approving chat is forgotten first.
 */
const MAX_REMEMBERED_APPROVAL_SESSIONS = 500;

/** How a chat's decision reaches Kilo's permission API. */
type KiloPermissionReply = 'once' | 'always' | 'reject';

type KiloServer = { url: string; close(): void };

/** One running turn, keyed in `activeTurns` by the session it runs for. */
type KiloTurn = {
  key: string;
  /** Ends the event stream and stops a server that is still starting. */
  abortController: AbortController;
  server: KiloServer | null;
  client: KiloClient | null;
  providerSessionId: string | null;
  aborted: boolean;
  /** Settles once a requested stop has finished (session aborted, server stopped). */
  abortFinished: Promise<void> | null;
  /** Wakes a turn that is waiting for Kilo to finish. */
  finish(): void;
};

/** A permission or question the turn is waiting on the chat to answer. */
type PendingKiloPrompt = {
  requestId: string;
  /** Session the chat knows the prompt by: the app session id when there is one. */
  sessionId: string | null;
  toolName: string;
  input: unknown;
  context: AnyRecord;
  receivedAt: Date;
  timer: ReturnType<typeof setTimeout> | undefined;
  answer(decision: ProviderPermissionDecision): void;
  /** Drops the prompt from the chat; `reason` marks a withdrawal (timeout, stop). */
  settle(reason?: string): void;
};

/** A rule an "Always allow" approved: Kilo permission plus one of its `always` patterns. */
type RememberedApproval = {
  permission: string;
  pattern: string;
};

const activeTurns = new Map<string, KiloTurn>();

/**
 * Servers of side questions currently answering, closed by the exit hook
 * alongside `activeTurns`'s. A side question's own `kilo serve` never
 * exits by itself (unlike the old `kilo run`), so a CloudCLI exit that
 * skipped this set would leave it running until the next start's reaper, or
 * forever if CloudCLI never starts again.
 */
const activeSideQuestionServers = new Set<KiloServer>();
const pendingPrompts = new Map<string, PendingKiloPrompt>();
// "Always allow" is remembered by Kilo only in its server's memory, and a
// turn's server stops with the turn. The approved patterns are kept here per
// chat instead (in memory, never persisted), so a later turn in the same chat
// is not asked again for what the user already allowed always.
const rememberedApprovals = new Map<string, RememberedApproval[]>();

// ---------------------------------------------------------------------------
// Permission modes and model options
// ---------------------------------------------------------------------------

/**
 * Picks the Kilo reply a permission request gets without asking the user,
 * or null when the chat has to ask.
 *
 * - bypassPermissions → `once` for everything, like `kilo run --auto`.
 * - acceptEdits       → `once` for file edits; everything else is asked.
 * - plan / default    → asked (plan's own agent already denies edits).
 *
 * Only `ask` rules produce a request at all: what the user's Kilo config
 * allows never gets here, and what it denies is denied by Kilo itself.
 *
 * Exported for tests only.
 */
export function resolveAutomaticPermissionReply(
  permissionMode: unknown,
  permission: string,
): KiloPermissionReply | null {
  if (permissionMode === 'bypassPermissions') {
    return 'once';
  }

  if (permissionMode === 'acceptEdits' && permission === 'edit') {
    return 'once';
  }

  return null;
}

/**
 * Maps a chat decision onto Kilo's permission reply. The chat asks for a
 * remembered approval with `rememberEntry`; for Kilo that is its own
 * `always`, whose patterns come from the request, not from the client. A
 * denial is a plain `reject`, which ends the turn like Kilo's own Reject.
 *
 * Exported for tests only.
 */
export function toKiloPermissionReply(decision: ProviderPermissionDecision): KiloPermissionReply {
  if (!decision.allow) {
    return 'reject';
  }

  return decision.rememberEntry ? 'always' : 'once';
}

function resolveKiloEffort(
  model: string | undefined,
  effort: unknown,
  modelsDefinition: ProviderModelsDefinition | null,
): string | undefined {
  const selectedModel = modelsDefinition?.OPTIONS?.find((option) => option.value === model);
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  return typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort
    : undefined;
}

/**
 * Splits a `provider/model` id the way `kilo run --model` does: at the first
 * slash, so model ids that contain slashes themselves stay whole.
 */
function parseKiloModel(model: string | undefined): { providerID: string; modelID: string } | undefined {
  if (!model) {
    return undefined;
  }

  const separator = model.indexOf('/');
  if (separator <= 0 || separator === model.length - 1) {
    return undefined;
  }

  return { providerID: model.slice(0, separator), modelID: model.slice(separator + 1) };
}

// ---------------------------------------------------------------------------
// Permission rules and "Always allow" memory
// ---------------------------------------------------------------------------

/**
 * Kilo's own wildcard matcher (`Wildcard.match` in its core package): `*`
 * matches anything, `?` one character, and a trailing ` *` also matches the
 * bare command, so `git status *` covers `git status`.
 */
function matchesKiloWildcard(input: string, pattern: string): boolean {
  const normalizedInput = input.replaceAll('\\', '/');
  let expression = pattern
    .replaceAll('\\', '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');

  if (expression.endsWith(' .*')) {
    expression = `${expression.slice(0, -3)}( .*)?`;
  }

  return new RegExp(`^${expression}$`, process.platform === 'win32' ? 'si' : 's').test(normalizedInput);
}

/**
 * Whether an earlier "Always allow" in this chat already covers a request:
 * every one of its patterns has to match an approved rule, the same test
 * Kilo applies to its own approvals.
 *
 * Exported for tests only.
 */
export function isCoveredByApprovals(
  approvals: RememberedApproval[] | undefined,
  permission: string,
  patterns: string[],
): boolean {
  if (!approvals?.length || patterns.length === 0) {
    return false;
  }

  return patterns.every((pattern) => approvals.some((rule) =>
    matchesKiloWildcard(permission, rule.permission) && matchesKiloWildcard(pattern, rule.pattern)));
}

function rememberApprovals(chatKey: string, permission: string, patterns: string[]): void {
  if (patterns.length === 0) {
    return;
  }

  const approvals = rememberedApprovals.get(chatKey) ?? [];
  for (const pattern of patterns) {
    if (!approvals.some((rule) => rule.permission === permission && rule.pattern === pattern)) {
      approvals.push({ permission, pattern });
    }
  }

  // Re-inserting moves the chat to the newest end of the map's order.
  rememberedApprovals.delete(chatKey);
  rememberedApprovals.set(chatKey, approvals);
  while (rememberedApprovals.size > MAX_REMEMBERED_APPROVAL_SESSIONS) {
    const oldestKey = rememberedApprovals.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    rememberedApprovals.delete(oldestKey);
  }
}

/**
 * Whether a ruleset denies a permission outright, the test Kilo uses to
 * hide a tool: the last rule naming the permission denies every pattern.
 */
function deniesEveryPattern(ruleset: KiloPermissionRuleset | undefined, permission: string): boolean {
  const rule = ruleset?.filter((candidate) => matchesKiloWildcard(permission, candidate.permission)).at(-1);
  return rule?.pattern === '*' && rule.action === 'deny';
}

/**
 * Re-enables the question tool on a session created by `kilo run`.
 *
 * Kilo's own CLI creates every session with a `question: deny` rule, because
 * nobody could answer there (7.10.0 resolves `question` as denied for its
 * default `code` agent). The chat can answer now, so a resumed session gets
 * one `question: allow` rule appended — Kilo's session update appends rules,
 * it cannot remove one — but only when the agent's own rules, which include
 * the user's config, do not deny questions themselves.
 */
async function allowQuestionsOnLegacySession(
  client: KiloClient,
  providerSessionId: string,
  agentName: string | undefined,
): Promise<void> {
  const session = (await client.session.get({ sessionID: providerSessionId })).data;
  if (!deniesEveryPattern(session?.permission, 'question')) {
    return;
  }

  const [agents, config] = await Promise.all([
    client.app.agents().then((result) => result.data ?? []),
    agentName ? Promise.resolve(undefined) : client.config.get().then((result) => result.data),
  ]);
  // `code` is Kilo's default primary agent, the one `kilo run` prompts under.
  const effectiveAgentName = agentName ?? config?.default_agent ?? 'code';
  const agent = agents.find((candidate) => candidate.name === effectiveAgentName);
  if (!agent || deniesEveryPattern(agent.permission, 'question')) {
    return;
  }

  await client.session.update({
    sessionID: providerSessionId,
    permission: [{ permission: 'question', pattern: '*', action: 'allow' }],
  });
}

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

/**
 * Shapes a Kilo question request as the input of the chat's
 * AskUserQuestion panel. `multiple` is Kilo's name for Claude's
 * `multiSelect`; `custom: false` hides the typed answer.
 */
function toAskUserQuestionInput(request: KiloQuestionRequest): AnyRecord {
  return {
    questions: request.questions.map((question) => ({
      question: question.question,
      header: question.header,
      options: question.options.map((option) => ({ label: option.label, description: option.description })),
      multiSelect: question.multiple === true,
      ...(question.custom === false ? { custom: false } : {}),
    })),
  };
}

/**
 * Reads the answers the chat sent for a question request: one list of labels
 * per question, in question order. Answers keyed by question text (the shape
 * Claude's panel uses) are accepted as one label each.
 *
 * Exported for tests only.
 */
export function readQuestionAnswers(
  updatedInput: unknown,
  questions: Array<{ question: string }>,
): string[][] {
  const answers = readObjectRecord(updatedInput)?.answers;
  const toLabels = (value: unknown): string[] => {
    if (Array.isArray(value)) {
      return value.filter((label): label is string => typeof label === 'string' && label.trim().length > 0);
    }
    return typeof value === 'string' && value.trim() ? [value] : [];
  };

  if (Array.isArray(answers)) {
    return questions.map((_, index) => toLabels(answers[index]));
  }

  const keyedAnswers = readObjectRecord(answers);
  return questions.map((question) => toLabels(keyedAnswers?.[question.question]));
}

// ---------------------------------------------------------------------------
// Token usage
// ---------------------------------------------------------------------------

function readKiloTokenUsage(sessionId: string | null) {
  const dbPath = getKiloDatabasePath();
  if (!sessionId || !fsSync.existsSync(dbPath)) {
    return null;
  }

  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const columns = db.prepare('PRAGMA table_info(session)').all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((column) => column.name));
    const requiredColumns = ['tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'];
    if (!requiredColumns.every((column) => columnNames.has(column))) {
      return null;
    }

    const row = db.prepare(`
      SELECT
        tokens_input AS inputTokens,
        tokens_output AS outputTokens,
        tokens_reasoning AS reasoningTokens,
        tokens_cache_read AS cacheReadTokens,
        tokens_cache_write AS cacheWriteTokens
      FROM session
      WHERE id = ?
    `).get(sessionId) as AnyRecord | undefined;

    if (!row) {
      return null;
    }

    const inputTokens = Number(row.inputTokens || 0) + Number(row.cacheReadTokens || 0);
    const outputTokens = Number(row.outputTokens || 0);
    const used = Number(row.inputTokens || 0)
      + outputTokens
      + Number(row.reasoningTokens || 0)
      + Number(row.cacheReadTokens || 0)
      + Number(row.cacheWriteTokens || 0);
    if (used <= 0) {
      return null;
    }

    return {
      used,
      inputTokens,
      outputTokens,
      breakdown: {
        input: inputTokens,
        output: outputTokens,
      },
    };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// ---------------------------------------------------------------------------
// Server lifetime
// ---------------------------------------------------------------------------

let exitHookInstalled = false;

/**
 * Stops the servers of turns still running when CloudCLI exits. The shutdown
 * handlers end with `process.exit`, which runs this synchronously; the SDK
 * signals its child at once (a process-tree kill on Windows).
 */
function installExitHook(): void {
  if (exitHookInstalled) {
    return;
  }

  exitHookInstalled = true;
  process.on('exit', () => {
    for (const turn of activeTurns.values()) {
      turn.abortController.abort();
      turn.server?.close();
    }
    for (const server of activeSideQuestionServers.values()) {
      server.close();
    }
  });
}

/**
 * Inline config from `KILO_CONFIG_CONTENT`. Kilo's SDK merges the server's
 * own `config` option into that variable instead of replacing it, so a value
 * the user set survives either way; passing it as `config` here keeps the
 * side question's config building (which layers an agent on top of it) and
 * the turn servers on the same footing.
 */
function readInlineConfig(): KiloConfig | undefined {
  const raw = process.env.KILO_CONFIG_CONTENT;
  if (!raw) {
    return undefined;
  }

  try {
    // Kilo accepts JSONC here, like in its config files.
    return readObjectRecord(JSON.parse(stripTrailingCommas(stripJsonComments(raw)))) as KiloConfig | null ?? undefined;
  } catch (error) {
    console.warn('[Kilo] KILO_CONFIG_CONTENT is not valid JSON, so the chat\'s Kilo server runs without it:', readErrorMessage(error));
    return undefined;
  }
}

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Stops turn servers that a CloudCLI process started and never stopped because
 * it was killed (SIGKILL, the OOM killer) before its exit hook could run. Such
 * a server never exits by itself: like OpenCode's, Kilo's `serve` keeps
 * running until something stops it.
 *
 * A process is only stopped when its environment names a CloudCLI owner that
 * is gone and its arguments are a turn server's (`serve --hostname=127.0.0.1
 * --port=…`), so commands the agent left running in the background are never
 * touched. The owner pid only means something inside the PID namespace that
 * issued it: a CloudCLI on the host also sees a container's processes in
 * /proc, and their owner pid would look dead from out here, so processes of
 * another (or an unreadable) namespace are skipped. Linux only: the
 * environment is read from /proc, which tests point at a fake tree.
 *
 * Used by the server entrypoint once at startup, through the providers module.
 */
export async function reapOrphanedKiloServers(procRoot = '/proc'): Promise<number> {
  if (process.platform !== 'linux') {
    return 0;
  }

  const ownNamespace = await readlink(path.join(procRoot, 'self', 'ns', 'pid')).catch(() => null);
  if (!ownNamespace) {
    return 0;
  }

  let reaped = 0;
  const entries = await readdir(procRoot).catch(() => [] as string[]);
  for (const entry of entries) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) {
      continue;
    }

    const pid = Number(entry);
    // Other users' processes are unreadable and skipped.
    const [environ, cmdline, namespace] = await Promise.all([
      readFile(path.join(procRoot, entry, 'environ'), 'utf8').catch(() => ''),
      readFile(path.join(procRoot, entry, 'cmdline'), 'utf8').catch(() => ''),
      readlink(path.join(procRoot, entry, 'ns', 'pid')).catch(() => null),
    ]);
    const owner = environ.split('\0').find((variable) => variable.startsWith(`${OWNER_PID_ENV}=`));
    const ownerPid = Number(owner?.slice(OWNER_PID_ENV.length + 1));
    const args = cmdline.split('\0');
    const isTurnServer = args.includes('serve')
      && args.includes('--hostname=127.0.0.1')
      && args.some((arg) => arg.startsWith('--port='));
    if (
      !isTurnServer
      || namespace !== ownNamespace
      || !Number.isInteger(ownerPid)
      || ownerPid <= 0
      || isProcessAlive(ownerPid)
    ) {
      continue;
    }

    try {
      process.kill(pid, 'SIGTERM');
      reaped += 1;
    } catch {
      // Gone already.
    }
  }

  return reaped;
}

/**
 * Reserves a free loopback port for a turn's server.
 *
 * Every turn's server gets a port of its own instead of Kilo's preferred
 * 4096: consecutive turns on the same address would let Node's fetch reuse a
 * kept-alive connection to the previous turn's server, which has just been
 * stopped, and the new turn's first request would fail.
 */
function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error('No free port for the Kilo server.'))));
    });
  });
}

/** Windows keeps PATH under any casing; every other platform spells it `PATH`. */
const findPathEnvKey = (env: NodeJS.ProcessEnv): string =>
  process.platform === 'win32'
    ? Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    : 'PATH';

/**
 * The file names a directory on PATH serves for the SDK's bare `kilo` spawn:
 * `kilo` itself, plus the Windows names cross-spawn resolves through PATHEXT.
 * They match the names [[resolveKiloCli]] looks for; a configured command with
 * any other name is started through the shim directory below.
 */
const BARE_KILO_SERVED_NAMES = process.platform === 'win32' ? ['kilo.exe', 'kilo.cmd'] : ['kilo'];

/** Whether the SDK's bare `kilo` spawn finds `command` under its own name in its directory. */
const isSpawnableAsBareKilo = (command: string): boolean => {
  const name = path.basename(command);
  return process.platform === 'win32'
    ? BARE_KILO_SERVED_NAMES.includes(name.toLowerCase())
    : BARE_KILO_SERVED_NAMES.includes(name);
};

/**
 * A throwaway directory whose `kilo` is the resolved install — a symlink on
 * POSIX; on Windows, where a symlink needs privileges, a `kilo.cmd` that
 * invokes it. It serves a `KILO_CLI_PATH` whose command is named anything
 * else (`my-kilo`, a `kilo` a shell alias stands for): putting the install's
 * own directory on PATH would still let another `kilo` from PATH win the
 * SDK's bare-name spawn. Null when the resolved command's own name serves it.
 */
async function makeKiloShimDir(command: string): Promise<string | null> {
  if (isSpawnableAsBareKilo(command)) {
    return null;
  }

  const shimDir = await mkdtemp(path.join(os.tmpdir(), 'kilo-shim-'));
  const shim = path.join(shimDir, process.platform === 'win32' ? 'kilo.cmd' : 'kilo');
  if (process.platform === 'win32') {
    await writeFile(shim, `@echo off\r\n"${command}" %*\r\n`);
  } else {
    await symlink(command, shim);
  }
  return shimDir;
}

/** Removes a shim directory whose server has stopped, or never started. Never throws. */
function removeKiloShimDir(shimDir: string | null): void {
  if (shimDir) {
    fsSync.rmSync(shimDir, { recursive: true, force: true });
  }
}

/**
 * Starts a private `kilo serve` for one turn through the SDK.
 *
 * The server listens on loopback only, and a random Basic-auth password keeps
 * other local processes and web pages from driving it. Kilo reads that
 * password from `KILO_SERVER_PASSWORD` only, and the SDK builds the child's
 * environment from `process.env` in the same synchronous step that spawns it,
 * so the variables are set just around that call and restored right after.
 * The question tool is switched on explicitly, since the chat can answer it.
 *
 * The SDK spawns the bare name `kilo`, so the resolved install goes first on
 * PATH around the spawn too: a server process's PATH often lacks it. The
 * resolved command's own directory is enough when the command is named
 * `kilo`; anything else ([[makeKiloShimDir]]'s directory, whose `kilo` is the
 * configured command) goes first instead, so the install the user configured
 * is the one that serves the turn. The shim's directory is removed when the
 * server is stopped, wherever that happens. When no install is resolved the
 * spawn fails with its own ENOENT, which the turn reports through the
 * not-installed message.
 */
async function startKiloServer(
  signal: AbortSignal,
  options: { config?: KiloConfig; unsetPermissionEnv?: boolean } = {},
): Promise<{ server: KiloServer; password: string }> {
  const port = await reserveFreePort();
  const password = crypto.randomBytes(24).toString('base64url');
  const childEnv: Record<string, string | undefined> = {
    KILO_SERVER_PASSWORD: password,
    KILO_SERVER_USERNAME: 'kilo',
    [OWNER_PID_ENV]: String(process.pid),
  };
  if (process.env.KILO_ENABLE_QUESTION_TOOL === undefined) {
    childEnv.KILO_ENABLE_QUESTION_TOOL = 'true';
  }
  // A side question's server config already names its own agent explicitly;
  // the user's own KILO_PERMISSION must not reach it (gate F8's sibling:
  // an env rule cannot shape a name it cannot predict either).
  if (options.unsetPermissionEnv) {
    childEnv.KILO_PERMISSION = undefined;
  }

  const cli = resolveKiloCli();
  const pathEnvKey = findPathEnvKey(process.env);
  const previousPath = cli ? process.env[pathEnvKey] : undefined;
  // The shim (needed only when the configured executable is not itself
  // `kilo`) is created before any environment mutation: a failure here
  // leaves the caller's environment untouched, and no await sits between the
  // password write below and the SDK spawn that reads it — concurrent starts
  // cannot exchange passwords while this one is preparing its shim.
  const shimDir = cli ? await makeKiloShimDir(cli.command) : null;
  const pathDir = shimDir ?? cli?.binDir ?? null;

  const previousEnv = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(childEnv)) {
    previousEnv.set(name, process.env[name]);
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }

  if (pathDir) {
    const rest = (previousPath ?? '').split(path.delimiter).filter((entry) => entry && entry !== pathDir);
    process.env[pathEnvKey] = [pathDir, ...rest].join(path.delimiter);
  }

  let starting: Promise<KiloServer>;
  try {
    starting = createKiloServer({
      hostname: '127.0.0.1',
      port,
      timeout: SERVER_START_TIMEOUT_MS,
      signal,
      config: options.config ?? readInlineConfig(),
    });
  } finally {
    if (pathDir) {
      if (previousPath === undefined) {
        delete process.env[pathEnvKey];
      } else {
        process.env[pathEnvKey] = previousPath;
      }
    }
    for (const [name, value] of previousEnv) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }

  let server: KiloServer;
  try {
    server = await starting;
  } catch (error) {
    // A failed start leaves no server behind that could still need the shim;
    // a retried start makes a fresh one.
    removeKiloShimDir(shimDir);
    throw error;
  }
  if (shimDir) {
    const closeServer = server.close.bind(server);
    // The shim is only needed while its server runs, so its directory goes
    // when the server does — through this close, which every stop site calls
    // (the turn's and the side question's finally, and the exit hook).
    server = {
      url: server.url,
      close: () => {
        closeServer();
        removeKiloShimDir(shimDir);
      },
    };
  }

  return { server, password };
}

/**
 * Whether a failed start is worth one more try: two servers migrating the
 * shared database at once can make one of them fail with `database is locked`,
 * and another process can take the reserved port before the server binds it.
 */
function isRetryableStartFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY|EADDRINUSE|address already in use/i.test(message);
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  const record = readObjectRecord(error);
  const data = readObjectRecord(record?.data);
  if (typeof data?.message === 'string' && data.message) {
    return data.message;
  }
  if (typeof record?.message === 'string' && record.message) {
    return record.message;
  }
  if (typeof record?.name === 'string' && record.name) {
    return record.name;
  }
  return String(error);
}

/** Whether an SDK call failed because Kilo no longer knows the request (already settled). */
function isNotFoundError(error: unknown): boolean {
  const cause = readObjectRecord(error instanceof Error ? error.cause : undefined);
  return cause?.status === 404;
}

/**
 * Whether a reported Kilo version is at least `minimum`. Snapshot and
 * development builds (`0.0.0-…`) and unparsable versions are let through.
 */
function isSupportedKiloVersion(version: string, minimum: string): boolean {
  const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(value)?.slice(1).map(Number);
  const reported = parse(version);
  const required = parse(minimum);
  if (!reported || !required || reported.every((part) => part === 0)) {
    return true;
  }

  for (let index = 0; index < 3; index += 1) {
    if (reported[index] !== required[index]) {
      return reported[index] > required[index];
    }
  }
  return true;
}

/** Refuses a Kilo too old to send the requests this runtime answers. */
async function assertSupportedKilo(client: KiloClient): Promise<void> {
  const upgradeHint = 'Update it, for example with `kilo upgrade`. See https://kilo.ai/docs/code-with-ai/platforms/cli.';
  let version: string | undefined;
  try {
    version = (await client.global.health()).data?.version;
  } catch (error) {
    // `/global/health` is on every release this floor covers, so a failure
    // means this server is not a Kilo CloudCLI can drive.
    throw new Error(
      `CloudCLI needs Kilo ${MIN_KILO_VERSION} or newer, and this Kilo did not report its version `
      + `(${readErrorMessage(error)}). ${upgradeHint}`,
    );
  }

  if (version && !isSupportedKiloVersion(version, MIN_KILO_VERSION)) {
    throw new Error(`Kilo ${version} is too old for CloudCLI, which needs ${MIN_KILO_VERSION} or newer. ${upgradeHint}`);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Lets microtasks queued by the caller (the abort handler's terminal `complete`) run first. */
const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Turn
// ---------------------------------------------------------------------------

/**
 * Runs one Kilo turn. Resolves when the turn completed, rejects when it
 * failed; an aborted turn resolves once its stop has finished, so the abort
 * handler's terminal `complete` is the one the chat receives.
 */
async function runKiloTurn(
  command: string,
  options: AnyRecord = {},
  writer: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  const {
    sessionId,
    projectPath,
    cwd,
    model,
    effort,
    sessionSummary,
    images,
    files,
    permissionMode,
  } = options;
  const appSessionId = typeof sessionId === 'string' && sessionId ? sessionId : null;
  // Callers pass the stable app session id; Kilo resumes with the
  // provider-native id recorded on the session row.
  const resumeSessionId = context.resolveProviderSessionId(appSessionId);
  const workingDir: string = cwd || projectPath || process.cwd();
  const userId = writer?.userId ?? null;

  let turnDone!: () => void;
  const turnFinished = new Promise<void>((resolve) => {
    turnDone = resolve;
  });
  const turn: KiloTurn = {
    key: appSessionId ?? resumeSessionId ?? `kilo-${Date.now()}`,
    abortController: new AbortController(),
    server: null,
    client: null,
    providerSessionId: resumeSessionId,
    aborted: false,
    abortFinished: null,
    finish: () => turnDone(),
  };
  activeTurns.set(turn.key, turn);
  installExitHook();

  const turnSessionId = () => appSessionId ?? turn.providerSessionId ?? turn.key;
  // "Always allow" is remembered per chat; direct callers without an app id
  // fall back to the Kilo session.
  const approvalsKey = () => appSessionId ?? turn.providerSessionId ?? turn.key;
  const send = (message: unknown) => writer.send(message);
  const sentErrors = new Set<string>();
  const sendError = (content: string) => {
    // Kilo can report one failure more than once (a prompt that fails
    // before it runs is published twice); the chat shows it once.
    if (sentErrors.has(content)) {
      return;
    }
    sentErrors.add(content);
    send(createNormalizedMessage({
      kind: 'error',
      content,
      sessionId: turnSessionId(),
      provider: PROVIDER,
    }));
  };
  const notify = (event: AnyRecord) => notifyUserIfEnabled({ userId, event: notificationEvent(event) });

  const turnPromptIds = new Set<string>();
  const userMessageIds = new Set<string>();
  const emittedParts = new Set<string>();
  let sawBusy = false;
  let turnEnded = false;
  let turnError: string | null = null;

  const failTurn = (message: string) => {
    sendError(message);
    turnError ??= message;
    turnDone();
  };

  const registerProviderSession = (providerSessionId: string) => {
    turn.providerSessionId = providerSessionId;
    // Direct callers without an app session id find the turn by the
    // provider-native id from now on.
    if (!appSessionId && turn.key !== providerSessionId) {
      if (activeTurns.get(turn.key) === turn) {
        activeTurns.delete(turn.key);
      }
      turn.key = providerSessionId;
      activeTurns.set(turn.key, turn);
    }

    writer.setSessionId?.(providerSessionId);
    send(createNormalizedMessage({
      kind: 'session_created',
      newSessionId: providerSessionId,
      sessionId: providerSessionId,
      provider: PROVIDER,
    }));
  };

  // Kilo's SDK wraps a failed reply into a real `Error` carrying the response
  // status in `cause` only when `throwOnError` is passed per call: its error
  // interceptor sees the call's own options, not the client-level one, so the
  // client-level `throwOnError` decides the throw but not the wrapping. The
  // settled-request test below reads that `cause.status`, so it is repeated
  // on the reply calls this runtime answers race-prone prompts with.
  const replyToPermission = async (requestId: string, reply: KiloPermissionReply) => {
    try {
      await turn.client!.permission.reply({ requestID: requestId, reply }, { throwOnError: true });
    } catch (error) {
      // Already settled by Kilo itself (its cascade after another reply).
      if (isNotFoundError(error) || turn.aborted || turnEnded) {
        return;
      }
      failTurn(`Kilo did not accept the permission reply: ${readErrorMessage(error)}`);
    }
  };

  const replyToQuestion = async (requestId: string, answers: string[][] | null) => {
    try {
      if (answers) {
        await turn.client!.question.reply({ requestID: requestId, answers }, { throwOnError: true });
      } else {
        await turn.client!.question.reject({ requestID: requestId }, { throwOnError: true });
      }
    } catch (error) {
      if (isNotFoundError(error) || turn.aborted || turnEnded) {
        return;
      }
      failTurn(`Kilo did not accept the answer: ${readErrorMessage(error)}`);
    }
  };

  /** Shows a request in the chat and holds it until it is answered or times out. */
  const askChat = (prompt: {
    requestId: string;
    toolName: string;
    input: unknown;
    context: AnyRecord;
    timeoutMs: number;
    onAnswer(decision: ProviderPermissionDecision): void;
    onTimeout(): void;
  }) => {
    const pending: PendingKiloPrompt = {
      requestId: prompt.requestId,
      // Keyed by the app session id so `chat.subscribe` can find it after a refresh.
      sessionId: appSessionId ?? turn.providerSessionId,
      toolName: prompt.toolName,
      input: prompt.input,
      context: prompt.context,
      receivedAt: new Date(),
      timer: undefined,
      answer: (decision) => {
        if (pendingPrompts.get(prompt.requestId) !== pending) {
          return;
        }
        // Announced on the run stream so the replay buffer and every other
        // tab watching the run drop the prompt as well.
        pending.settle();
        prompt.onAnswer(decision);
      },
      settle: (reason) => {
        if (pendingPrompts.get(prompt.requestId) !== pending) {
          return;
        }
        clearTimeout(pending.timer);
        pendingPrompts.delete(prompt.requestId);
        turnPromptIds.delete(prompt.requestId);
        send(createNormalizedMessage({
          kind: reason ? 'permission_cancelled' : 'permission_resolved',
          requestId: prompt.requestId,
          ...(reason ? { reason } : {}),
          sessionId: turnSessionId(),
          provider: PROVIDER,
        }));
      },
    };

    pendingPrompts.set(prompt.requestId, pending);
    turnPromptIds.add(prompt.requestId);
    if (prompt.timeoutMs > 0) {
      pending.timer = setTimeout(() => {
        pending.settle('timeout');
        prompt.onTimeout();
      }, prompt.timeoutMs);
    }

    send(createNormalizedMessage({
      kind: 'permission_request',
      requestId: prompt.requestId,
      toolName: prompt.toolName,
      input: prompt.input,
      context: prompt.context,
      sessionId: turnSessionId(),
      provider: PROVIDER,
    }));
  };

  const handlePermissionAsked = (request: KiloPermissionRequest) => {
    // A stopping or finished turn asks nobody; its server is about to go.
    if (turn.aborted || turnEnded) {
      return;
    }
    const automaticReply = resolveAutomaticPermissionReply(permissionMode, request.permission)
      ?? (isCoveredByApprovals(rememberedApprovals.get(approvalsKey()), request.permission, request.patterns) ? 'once' : null);
    if (automaticReply) {
      void replyToPermission(request.id, automaticReply);
      return;
    }

    askChat({
      requestId: request.id,
      toolName: request.permission,
      input: { ...request.metadata, patterns: request.patterns },
      // `always` is what "Always allow" approves; the chat shows it beside the button.
      context: { patterns: request.patterns, always: request.always },
      timeoutMs: TOOL_APPROVAL_TIMEOUT_MS,
      onAnswer: (decision) => {
        const reply = toKiloPermissionReply(decision);
        if (reply === 'always') {
          rememberApprovals(approvalsKey(), request.permission, request.always);
        }
        void replyToPermission(request.id, reply);
      },
      onTimeout: () => void replyToPermission(request.id, 'reject'),
    });

    notify({
      provider: PROVIDER,
      sessionId: turnSessionId(),
      kind: 'action_required',
      code: 'permission.required',
      meta: { toolName: request.permission, sessionName: sessionSummary },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `kilo:permission:${turnSessionId()}:${request.id}`,
    });
  };

  const handleQuestionAsked = (request: KiloQuestionRequest) => {
    if (turn.aborted || turnEnded) {
      return;
    }
    // Nobody is asked in bypassPermissions (also how /api/agent runs), and a
    // dismissed question would end the turn, so the agent is told the
    // questions went unanswered and carries on.
    if (permissionMode === 'bypassPermissions' || request.questions.length === 0) {
      void replyToQuestion(request.id, request.questions.map(() => []));
      return;
    }

    askChat({
      requestId: request.id,
      toolName: 'AskUserQuestion',
      input: toAskUserQuestionInput(request),
      // Tells the panel to answer with one label list per question and to
      // offer Dismiss, which rejects the question in Kilo.
      context: { answerFormat: 'label-lists' },
      timeoutMs: QUESTION_TIMEOUT_MS,
      onAnswer: (decision) => {
        void replyToQuestion(
          request.id,
          decision.allow ? readQuestionAnswers(decision.updatedInput, request.questions) : null,
        );
      },
      onTimeout: () => void replyToQuestion(request.id, null),
    });

    notify({
      provider: PROVIDER,
      sessionId: turnSessionId(),
      kind: 'action_required',
      code: 'agent.notification',
      meta: { message: request.questions[0]?.question || 'Kilo has a question for you', sessionName: sessionSummary },
      severity: 'warning',
      requiresUserAction: true,
      dedupeKey: `kilo:question:${turnSessionId()}:${request.id}`,
    });
  };

  /**
   * Forwards one finished part of the chat's own session in the shape
   * `kilo run --format json` printed (`{ type, timestamp, sessionID, part }`),
   * so the shared normalizer turns it into the same chat messages as before.
   * Subagent sessions are left out, as `run` left them out: their work shows
   * inside the `task` call that spawned them.
   */
  const forwardPart = (part: KiloPart) => {
    let lineType: string | null = null;
    if (part.type === 'text' && part.time?.end && !userMessageIds.has(part.messageID)) {
      lineType = 'text';
    } else if (part.type === 'reasoning' && part.time?.end) {
      lineType = 'reasoning';
    } else if (part.type === 'tool' && (part.state.status === 'completed' || part.state.status === 'error')) {
      lineType = 'tool_use';
    } else if (part.type === 'step-finish') {
      lineType = 'step_finish';
    }

    if (!lineType || emittedParts.has(part.id)) {
      return;
    }
    emittedParts.add(part.id);

    for (const message of context.normalizeMessage(
      { type: lineType, timestamp: Date.now(), sessionID: part.sessionID, part },
      turnSessionId(),
    )) {
      send(message);
    }
  };

  const handleEvent = (event: KiloEvent) => {
    switch (event.type) {
      case 'message.updated': {
        if (event.properties.info.role === 'user') {
          userMessageIds.add(event.properties.info.id);
        }
        return;
      }
      case 'message.part.updated': {
        if (event.properties.part.sessionID === turn.providerSessionId) {
          forwardPart(event.properties.part);
        }
        return;
      }
      case 'permission.asked': {
        handlePermissionAsked(event.properties);
        return;
      }
      case 'question.asked': {
        handleQuestionAsked(event.properties);
        return;
      }
      case 'permission.replied':
      case 'question.replied':
      case 'question.rejected': {
        // Settled without the chat: Kilo answers the rest of a session's
        // prompts itself after an Always allow or a Deny.
        pendingPrompts.get(event.properties.requestID)?.settle();
        return;
      }
      case 'session.error': {
        const { sessionID, error } = event.properties;
        if (!sessionID || sessionID !== turn.providerSessionId || !error || turnEnded) {
          return;
        }
        // The abort of a stopped turn is not an error worth a message.
        if (error.name !== 'MessageAbortedError') {
          const message = readErrorMessage(error);
          sendError(message);
          turnError ??= message;
        }
        // A prompt that fails before its loop starts never reports busy/idle.
        if (!sawBusy) {
          turnDone();
        }
        return;
      }
      case 'session.status': {
        if (event.properties.sessionID !== turn.providerSessionId) {
          return;
        }
        if (event.properties.status.type === 'busy') {
          sawBusy = true;
        } else if (event.properties.status.type === 'idle' && sawBusy) {
          turnDone();
        }
        return;
      }
      default:
        return;
    }
  };

  let connected!: () => void;
  const eventStreamConnected = new Promise<void>((resolve) => {
    connected = resolve;
  });
  let eventLoop: Promise<void> = Promise.resolve();
  let completedNormally = false;

  try {
    const hasAttachments =
      normalizeAttachmentDescriptors(images).length > 0
      || normalizeAttachmentDescriptors(files).length > 0;
    const promptText = typeof command === 'string' ? command.trim() : '';
    if (!promptText && !hasAttachments) {
      throw new Error('Kilo needs a message to run.');
    }
    // Attachments ride along as path lists appended to the prompt; the agent
    // reads them with its own tools and the history reader strips the tags.
    const promptWithAttachments = appendFilesInputTag(appendImagesInputTag(promptText, images), files);

    const resolvedModel = await context.resolveResumeModel(appSessionId ?? undefined, model);
    let effortModels: ProviderModelsDefinition | null = null;
    try {
      effortModels = await context.getProviderModels();
    } catch (error) {
      console.warn('[Kilo] Unable to load provider models for effort validation:', error);
    }
    const variant = resolveKiloEffort(resolvedModel, effort, effortModels);

    if (turn.aborted) {
      throw new Error('aborted');
    }
    let started: Awaited<ReturnType<typeof startKiloServer>>;
    try {
      started = await startKiloServer(turn.abortController.signal);
    } catch (error) {
      if (turn.aborted || !isRetryableStartFailure(error)) {
        throw error;
      }
      started = await startKiloServer(turn.abortController.signal);
    }
    turn.server = started.server;
    if (turn.aborted) {
      throw new Error('aborted');
    }

    const client = createKiloClient({
      baseUrl: started.server.url,
      directory: workingDir,
      headers: { Authorization: `Basic ${Buffer.from(`kilo:${started.password}`).toString('base64')}` },
      throwOnError: true,
    });
    turn.client = client;
    await assertSupportedKilo(client);

    // Subscribe before anything is sent, so no event of the turn is missed.
    // One attempt only: a private server that drops the stream has stopped.
    let streamError: unknown = null;
    const { stream } = await client.event.subscribe({}, {
      signal: turn.abortController.signal,
      sseMaxRetryAttempts: 1,
      onSseError: (error: unknown) => {
        streamError = error;
      },
    });
    eventLoop = (async () => {
      try {
        for await (const event of stream) {
          if (event.type === 'server.connected') {
            connected();
            continue;
          }
          try {
            handleEvent(event);
          } catch (error) {
            // One event that cannot be handled must not end the turn.
            console.error('[Kilo] Failed to handle an event:', event.type, readErrorMessage(error));
          }
        }
      } catch (error) {
        streamError ??= error;
      }
      if (!turn.aborted && !turnEnded) {
        failTurn(streamError
          ? `Lost the connection to the Kilo server: ${readErrorMessage(streamError)}`
          : 'The Kilo server stopped unexpectedly.');
      }
    })();

    await Promise.race([
      withTimeout(eventStreamConnected, EVENT_STREAM_CONNECT_TIMEOUT_MS, 'The Kilo event stream did not connect.'),
      turnFinished.then(() => {
        throw new Error(turnError ?? 'The Kilo event stream ended before it connected.');
      }),
    ]);

    const agent = permissionMode === 'plan' ? 'plan' : undefined;
    if (turn.providerSessionId) {
      if (permissionMode !== 'bypassPermissions') {
        try {
          await allowQuestionsOnLegacySession(client, turn.providerSessionId, agent);
        } catch (error) {
          // A session Kilo does not know fails the prompt below with its own error.
          console.warn('[Kilo] Could not check the session for a question rule:', readErrorMessage(error));
        }
      }
    } else {
      const created = (await client.session.create({})).data;
      if (!created?.id) {
        throw new Error('Kilo did not create a session.');
      }
      registerProviderSession(created.id);
    }

    if (turn.aborted) {
      throw new Error('aborted');
    }
    await client.session.promptAsync({
      sessionID: turn.providerSessionId!,
      agent,
      model: parseKiloModel(resolvedModel),
      variant,
      parts: [{ type: 'text', text: promptWithAttachments }],
    });

    await turnFinished;
    completedNormally = !turnError;
  } catch (error) {
    if (!turn.aborted) {
      let message = readErrorMessage(error);
      if (!turn.server && !(await context.isProviderInstalled())) {
        message = NOT_INSTALLED_MESSAGE;
      }
      sendError(message);
      turnError ??= message;
    }
  } finally {
    turnEnded = true;
    // Whatever is still open was asked of a turn that has ended.
    for (const requestId of Array.from(turnPromptIds)) {
      pendingPrompts.get(requestId)?.settle('cancelled');
    }

    if (turn.aborted) {
      await turn.abortFinished;
    }
    connected();
    turn.abortController.abort();
    turn.server?.close();
    await eventLoop;
    for (const requestId of Array.from(turnPromptIds)) {
      pendingPrompts.get(requestId)?.settle('cancelled');
    }
    if (activeTurns.get(turn.key) === turn) {
      activeTurns.delete(turn.key);
    }
  }

  const finalSessionId = turnSessionId();
  if (turn.aborted) {
    // The abort handler sends the terminal `complete` (aborted: true) on this
    // turn's behalf. Settling only after the stop has finished — including a
    // stop that landed while the stream was draining — keeps the chat's
    // safety-net `complete` from arriving first.
    await turn.abortFinished;
    await nextMacrotask();
    // A stopped turn is a cancellation, reported the way Claude reports one,
    // not as a failure or a completion.
    reportRunStopped({
      userId,
      provider: PROVIDER,
      sessionId: finalSessionId,
      sessionName: sessionSummary,
      stopReason: 'aborted',
    });
    return;
  }

  // Kilo's own database is keyed by the provider-native id.
  const tokenBudget = readKiloTokenUsage(turn.providerSessionId);
  if (tokenBudget) {
    send(createNormalizedMessage({
      kind: 'status',
      text: 'token_budget',
      tokenBudget,
      sessionId: finalSessionId,
      provider: PROVIDER,
    }));
  }

  send(createCompleteMessage({ provider: PROVIDER, sessionId: finalSessionId, exitCode: completedNormally ? 0 : 1 }));

  if (completedNormally) {
    reportRunStopped({
      userId,
      provider: PROVIDER,
      sessionId: finalSessionId,
      sessionName: sessionSummary,
      stopReason: 'completed',
    });
    return;
  }

  reportRunFailed({
    userId,
    provider: PROVIDER,
    sessionId: finalSessionId,
    sessionName: sessionSummary,
    error: turnError ?? 'Kilo run failed',
  });
  throw new Error(turnError ?? 'Kilo run failed');
}

/**
 * Stops the turn running for a session: withdraws its open prompts, aborts the
 * Kilo session so a running tool command ends too, then stops the server.
 * The caller sends the terminal `complete` (aborted: true) once this returns.
 */
async function abortKiloSession(sessionId: string): Promise<boolean> {
  const turn = activeTurns.get(sessionId);
  if (!turn) {
    return false;
  }

  // A second stop (Stop pressed twice, Esc twice) waits for the first one, so
  // the run is reported stopped only once the turn really has been.
  if (turn.aborted) {
    await turn.abortFinished;
    return true;
  }

  // Flagged synchronously so the turn emits no `complete` of its own.
  turn.aborted = true;
  turn.abortFinished = (async () => {
    for (const prompt of Array.from(pendingPrompts.values())) {
      if (prompt.sessionId === sessionId || prompt.sessionId === turn.providerSessionId) {
        prompt.settle('cancelled');
      }
    }

    if (turn.client && turn.providerSessionId) {
      try {
        await withTimeout(
          turn.client.session.abort({ sessionID: turn.providerSessionId }),
          SESSION_ABORT_TIMEOUT_MS,
          'Kilo did not confirm the abort in time.',
        );
      } catch (error) {
        console.warn('[Kilo] Session abort failed, stopping the server:', readErrorMessage(error));
      }
    }

    turn.abortController.abort();
    turn.server?.close();
  })();
  turn.finish();

  await turn.abortFinished;
  return true;
}

/**
 * Applies the chat's answer to a pending Kilo permission or question.
 * Called for every provider's requests, so unknown ids are ignored.
 */
function resolveKiloPrompt(requestId: string, decision: ProviderPermissionDecision): void {
  pendingPrompts.get(requestId)?.answer(decision);
}

/**
 * Pending prompts of a session, replayed to a client that subscribes after a
 * refresh. Same shape as the Claude runtime's pending approvals.
 */
function getPendingKiloPrompts(sessionId: string) {
  return Array.from(pendingPrompts.values())
    .filter((prompt) => prompt.sessionId === sessionId)
    .map((prompt) => ({
      requestId: prompt.requestId,
      toolName: prompt.toolName,
      input: prompt.input,
      context: prompt.context,
      sessionId,
      receivedAt: prompt.receivedAt,
    }));
}

/**
 * Whether a turn is running for a session. Used by the Kilo sessions
 * provider, which treats subagents of a running turn as still in progress.
 */
export function isKiloSessionActive(sessionId: string): boolean {
  return activeTurns.has(sessionId);
}

// ---------------------------------------------------------------------------
// Side questions
// ---------------------------------------------------------------------------

/**
 * What the per-question agent may use: read-only, with Kilo's own
 * environment-file protection kept on `read` (a plain `read: 'allow'` would
 * re-open the patterns Kilo's own defaults deny). Rules are ordered and
 * the last match wins, so the wildcard denial comes first. Unchanged from the
 * CLI-era OpenCode side question, whose permission model Kilo inherits
 * (`git show 2c691244:…/opencode-runtime.provider.js`).
 *
 * Exported for tests only.
 */
export function buildKiloSideQuestionPermission(): Record<string, unknown> {
  return {
    '*': 'deny',
    read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' },
    grep: 'allow',
    glob: 'allow',
    list: 'allow',
    edit: 'deny',
    bash: 'deny',
    task: 'deny',
    webfetch: 'deny',
    external_directory: 'deny',
  };
}

/**
 * The user's own inline config (if any) with `agentName` defined as a
 * read-only side-question agent. The name is fresh per question (gate F8 of
 * the cut-review: a project or global kilo config cannot predict it), so
 * a `sidequestion` agent from the user's own config can neither replace nor
 * merge into this one; every other key of the user's config stays.
 *
 * Exported for tests only.
 */
export function buildKiloSideQuestionConfig(agentName: string): KiloConfig {
  const userConfig = (readInlineConfig() ?? {}) as AnyRecord;
  const sideQuestionAgent = {
    mode: 'primary',
    description: 'Read-only fork answering a side question: looks, never touches.',
    prompt: SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
    permission: buildKiloSideQuestionPermission(),
  };
  return {
    ...userConfig,
    agent: { ...((userConfig.agent as AnyRecord | undefined) ?? {}), [agentName]: sideQuestionAgent },
  } as KiloConfig;
}

/**
 * Asks a question on the side of an active kilo session: forks the
 * parent session into a private `kilo serve`, under a fresh, read-only
 * agent, and deletes the fork when done. Never rejects: every failure comes
 * back as an `error` outcome, as `SideQuestionRuntime` requires.
 *
 * Per the plan's contract: nothing is ever sent to the parent session itself
 * after the fork, and only the text of assistant messages this prompt
 * created streams to `sink.delta` — not the question's own text part, and not
 * the parent's history the fork copies in (every message id already on the
 * fork right after it was created is history, not this answer).
 */
async function askKiloSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  _context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  const { providerSessionId, projectPath, question, model, signal } = request;
  if (!providerSessionId) {
    return { status: 'error', error: 'This Kilo session has no provider session to ask a side question on yet.', answer: '' };
  }

  const workingDir = projectPath || process.cwd();
  const startedAt = Date.now();
  // Registered before anything else: the fork's row can reach the database,
  // and the session synchronizer, before the fork's id comes back.
  const pendingToken = kiloSideQuestionForks.registerPending(workingDir, startedAt);
  const agentName = `sidequestion-${crypto.randomUUID()}`;
  const config = buildKiloSideQuestionConfig(agentName);

  let answer = '';
  let forkId: string | null = null;
  let server: KiloServer | null = null;
  let client: KiloClient | null = null;
  // Bound to the start only: once the server has started, a dismiss is
  // handled below instead, so this signal must not keep killing it (the
  // SDK's bindAbort would otherwise kill a started server on a later abort).
  const startAbort = new AbortController();
  const stopStart = () => startAbort.abort();
  signal.addEventListener('abort', stopStart);
  const loopAbort = new AbortController();

  try {
    try {
      let started: Awaited<ReturnType<typeof startKiloServer>>;
      try {
        started = await startKiloServer(startAbort.signal, { config, unsetPermissionEnv: true });
      } catch (error) {
        if (startAbort.signal.aborted || !isRetryableStartFailure(error)) {
          throw error;
        }
        started = await startKiloServer(startAbort.signal, { config, unsetPermissionEnv: true });
      }
      server = started.server;
      activeSideQuestionServers.add(server);
      // Registered only now that a server actually exists to leak; closed
      // below in the `finally`, the same instant it is removed from the set.
      installExitHook();

      client = createKiloClient({
        baseUrl: server.url,
        directory: workingDir,
        headers: { Authorization: `Basic ${Buffer.from(`kilo:${started.password}`).toString('base64')}` },
        throwOnError: true,
      });
    } finally {
      signal.removeEventListener('abort', stopStart);
    }

    if (signal.aborted) {
      throw new Error('The side question was dismissed.');
    }

    // Subscribed before anything is sent, so no event of the fork is missed;
    // one retry attempt only, like a turn's own subscription.
    const { stream } = await client.event.subscribe({}, { signal: loopAbort.signal, sseMaxRetryAttempts: 1 });
    const events = stream[Symbol.asyncIterator]();
    await withTimeout(events.next(), SERVER_START_TIMEOUT_MS, 'The Kilo event stream did not connect.');

    if (signal.aborted) {
      throw new Error('The side question was dismissed.');
    }
    const forked = (await client.session.fork({ sessionID: providerSessionId })).data;
    forkId = forked?.id ?? null;
    if (!forkId) {
      throw new Error('Kilo did not fork the session.');
    }
    kiloSideQuestionForks.add(forkId);
    kiloSideQuestionForks.clearPending(pendingToken);

    if (signal.aborted) {
      throw new Error('The side question was dismissed.');
    }

    // Right after the fork: every message id already here is copied parent
    // history, never this question's own answer (gate F1 of the cut-review).
    const historyIds = new Set(
      ((await client.session.messages({ sessionID: forkId })).data ?? []).map((entry) => entry.info.id),
    );
    const assistantMessageIds = new Set<string>();
    const streamedByPart = new Map<string, string>();
    // `message.part.delta` names only a part id and a field, and reasoning
    // parts stream on the field `text` too (measured on OpenCode 1.18.30 with
    // a thinking model, whose delta shape Kilo keeps). The type comes from the
    // part's own `message.part.updated`, which Kilo publishes empty at
    // text-start, before any delta.
    const partTypes = new Map<string, string>();
    // A model often writes a progress note and the answer as separate text
    // parts; a new part after text already sent starts a new paragraph.
    let currentTextPartId: string | null = null;
    const appendAnswerText = (partId: string, chunk: string) => {
      if (answer && partId !== currentTextPartId) {
        answer += SIDE_QUESTION_ANSWER_SEPARATOR;
        sink.delta(SIDE_QUESTION_ANSWER_SEPARATOR);
      }
      currentTextPartId = partId;
      answer += chunk;
      sink.delta(chunk);
    };

    await client.session.promptAsync({
      sessionID: forkId,
      agent: agentName,
      model: parseKiloModel(model ?? undefined),
      parts: [{ type: 'text', text: question }],
    });

    const dismissed = new Promise<'dismissed'>((resolve) => {
      if (signal.aborted) {
        resolve('dismissed');
        return;
      }
      signal.addEventListener('abort', () => resolve('dismissed'), { once: true });
    });

    let sawBusy = false;
    for (;;) {
      const next = await Promise.race([events.next(), dismissed]);
      if (next === 'dismissed') {
        await client.session.abort({ sessionID: forkId }).catch(() => undefined);
        return { status: 'error', error: 'The side question was dismissed.', answer };
      }
      if (next.done) {
        return { status: 'error', error: 'The Kilo server stopped unexpectedly.', answer };
      }

      const event = next.value;
      if (event.type === 'message.updated') {
        const info = event.properties.info;
        if (info.sessionID === forkId && info.role === 'assistant' && !historyIds.has(info.id)) {
          assistantMessageIds.add(info.id);
        }
        continue;
      }
      if (event.type === 'message.part.updated') {
        const part = event.properties.part;
        if (part.sessionID === forkId) {
          partTypes.set(part.id, part.type);
        }
        if (part.sessionID === forkId && part.type === 'text' && assistantMessageIds.has(part.messageID)) {
          const already = streamedByPart.get(part.id) ?? '';
          const delta = part.text.slice(already.length);
          streamedByPart.set(part.id, part.text);
          if (delta) {
            appendAnswerText(part.id, delta);
          }
        }
        continue;
      }
      // OpenCode 1.18.30 (and Kilo with it) streams a text part's actual text
      // through this event, not `message.part.updated` (which only fires
      // empty at `text-start` and full at `text-end`). Tracked in the same
      // `streamedByPart` map so the
      // `text-end` update above adds only whatever this loop has not already
      // sent — it recomputes the remainder from `part.text`, so it never
      // double-counts regardless of which event got there first. A delta for
      // a part of unknown type is dropped rather than guessed: nothing is
      // lost, because that part's text-end update still sends its whole text.
      if (event.type === 'message.part.delta') {
        const { sessionID, messageID, partID, field, delta } = event.properties;
        if (
          sessionID === forkId && field === 'text' && partTypes.get(partID) === 'text'
          && assistantMessageIds.has(messageID) && delta
        ) {
          const already = streamedByPart.get(partID) ?? '';
          streamedByPart.set(partID, already + delta);
          appendAnswerText(partID, delta);
        }
        continue;
      }
      if (event.type === 'session.error') {
        if (event.properties.sessionID === forkId && event.properties.error) {
          return { status: 'error', error: readErrorMessage(event.properties.error), answer };
        }
        continue;
      }
      if (event.type === 'session.status' && event.properties.sessionID === forkId) {
        if (event.properties.status.type === 'busy') {
          sawBusy = true;
        } else if (event.properties.status.type === 'idle' && sawBusy) {
          return { status: 'done', answer };
        }
      }
    }
  } catch (error) {
    if (signal.aborted) {
      return { status: 'error', error: 'The side question was dismissed.', answer };
    }
    return { status: 'error', error: readErrorMessage(error), answer };
  } finally {
    signal.removeEventListener('abort', stopStart);
    loopAbort.abort();
    if (forkId) {
      // A stalled delete must not keep the private server from stopping:
      // dismissal already released its caller, so the cleanup runs on a
      // short budget and the fork row is left behind instead.
      const deleteCall = client?.session.delete({ sessionID: forkId }).then(() => undefined).catch(() => undefined) ?? Promise.resolve();
      await withTimeout(deleteCall, SIDE_QUESTION_CLEANUP_TIMEOUT_MS, 'The Kilo fork cleanup did not finish in time.').catch(() => undefined);
      kiloSideQuestionForks.delete(forkId);
    }
    kiloSideQuestionForks.clearPending(pendingToken);
    if (server) {
      activeSideQuestionServers.delete(server);
    }
    server?.close();
  }
}

/**
 * The Kilo runtime facet. Used by the Kilo provider wrapper, through
 * which providerRuntimeService runs chat turns, scheduled messages and
 * /api/agent runs, and routes the chat's permission answers.
 */
export const kiloRuntime = {
  run: runKiloTurn,
  abort: abortKiloSession,
  askSideQuestion: askKiloSideQuestion,
  permissions: {
    resolve: resolveKiloPrompt,
    listPending: getPendingKiloPrompts,
  },
};
