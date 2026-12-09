import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { WebSocket } from 'ws';

import { sessionsDb, userPreferencesDb } from '@/modules/database/index.js';
import {
  MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION,
  providerCapabilitiesService,
  providerModelsService,
  sessionsService,
  sideQuestionsService,
} from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
  SideQuestion,
  SideQuestionEvent,
  SideQuestionRuntime,
} from '@/shared/types.js';
import { parseIncomingJsonObject, SIDE_QUESTION_ID_PATTERN } from '@/shared/utils.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.cloudcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = SideQuestionRuntime & {
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  stopBackgroundTask(provider: LLMProvider, sessionId: string, taskId: string): Promise<boolean>;
  /** Delivers a message into the session's running turn; false when no turn can take it. */
  steer(provider: LLMProvider, sessionId: string, command: string, options: AnyRecord): Promise<boolean>;
  /** Whether a provider runtime still holds background work for the session after its turn ended. */
  hasBackgroundWork(sessionId: string): boolean;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
  /**
   * Reads the new-session model/effort defaults the user saved in the settings
   * page. Defaults to the auth.db copy; tests inject their own reader.
   */
  readChatDefaults?: (userId: number, provider: LLMProvider) => unknown;
};

/** Where the settings page stores the per-provider new-session defaults. */
const CHAT_DEFAULTS_PREFERENCE_KEY = 'chatDefaults';

/** The model/effort a turn runs with after applying the saved defaults. */
type ResolvedChatDefaults = {
  model: string | null;
  effort: string | null;
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const readNonEmptyString = (value: unknown): string | null => (
  typeof value === 'string' && value.trim() ? value.trim() : null
);

/**
 * The client's own choice for one option, or null when it left the field open.
 *
 * The composer's first entry sends the literal `default`, which means "let the
 * provider decide" rather than naming a model, so it counts as unspecified
 * here. That is different from a *recorded* `default`, which is the user's
 * explicit answer for this session and must be preserved.
 */
const readExplicitOption = (value: unknown, explicitDefaults: boolean, hasSavedFallback = true): string | null => {
  const normalized = readNonEmptyString(value);
  return normalized === 'default' && !explicitDefaults && hasSavedFallback ? null : normalized;
};

function readStoredChatDefaults(userId: number, provider: LLMProvider): unknown {
  void provider;
  return userPreferencesDb.getPreferences(userId)[CHAT_DEFAULTS_PREFERENCE_KEY] ?? null;
}

/**
 * The settings page's "new session defaults" are the user's standing answer
 * for how a turn runs when the client leaves the choice open. A browser sends
 * its composer value on every turn, but scripts and other clients often send
 * nothing (or the literal `default`), and those turns used to fall through to
 * the provider CLI's own default — which is no reasoning effort at all.
 *
 * An explicit client value always wins; `default` is treated as "unspecified"
 * because that is what the composer's first choice means. The stored value is
 * applied per provider, so switching the provider in the settings page does
 * not leak one provider's effort level into another.
 */
function resolveChatDefaults(
  provider: LLMProvider,
  userId: string | number | null,
  clientOptions: AnyRecord,
  dependencies: ChatWebSocketDependencies,
): ResolvedChatDefaults {
  const empty: ResolvedChatDefaults = { model: null, effort: null };

  const numericUserId = typeof userId === 'number' ? userId : Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
    return empty;
  }

  const read = dependencies.readChatDefaults ?? readStoredChatDefaults;
  let stored: unknown;
  try {
    stored = read(numericUserId, provider);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Chat] Could not read stored chat defaults: ${message}`);
    return empty;
  }

  const providerDefaults = isRecord(stored) && isRecord(stored[provider]) ? stored[provider] : null;
  if (!providerDefaults) {
    return empty;
  }

  const explicitDefaults = clientOptions.explicitModelAndEffort === true;
  const isUnspecified = (value: unknown): boolean => readExplicitOption(value, explicitDefaults) === null;

  return {
    model: isUnspecified(clientOptions.model) ? readNonEmptyString(providerDefaults.model) : null,
    effort: isUnspecified(clientOptions.effort) ? readNonEmptyString(providerDefaults.effort) : null,
  };
}

/**
 * Effort levels one model declares in the provider catalog, or `null` when the
 * catalog cannot answer for it. A saved default may only fill an effort the
 * resolved model actually offers: handing `ultra` to a model that stops at
 * `xhigh` either gets the turn rejected or is silently normalized, and the
 * session row would then claim an effort the turn did not run with.
 *
 * A listed model that declares no levels returns an empty set, so a stale saved
 * effort is dropped for it too. An unlisted model returns `null`: it may be a
 * gateway model the catalog does not describe, so its saved effort is kept.
 */
const readModelEffortLevels = async (
  provider: LLMProvider,
  model: string | null,
): Promise<Set<string> | null> => {
  if (!model) {
    return null;
  }
  try {
    const catalog = await providerModelsService.getProviderModels(provider);
    const option = catalog.OPTIONS.find((entry) => entry.value === model);
    if (!option) {
      return null;
    }
    return new Set(option.effort?.values?.map((entry) => entry.value) ?? []);
  } catch (error) {
    console.warn(`[Chat] Could not read effort levels for ${provider}/${model}:`, error);
    return null;
  }
};

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string,
  extra: AnyRecord = {}
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
    ...extra,
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.send');
  if (!resolved) {
    return;
  }

  await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * Shared front half of `chat.send` and `chat.edit-send`: the session row and
 * provider come from the database, never from the client.
 */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(
      ws,
      'SESSION_NOT_FOUND',
      `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
      sessionId
    );
    return null;
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    sendProtocolError(ws, 'UNSUPPORTED_PROVIDER', `Provider "${provider}" is not available.`, sessionId);
    return null;
  }

  return { sessionId, session, provider };
}

/**
 * The attachments a send names, from any of the option keys clients use,
 * narrowed to files in the upload store and with duplicates dropped.
 */
function readVerifiedAttachments(clientOptions: AnyRecord): ChatAttachmentDescriptor[] {
  const attachmentCandidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
  return verifiedAttachments.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
): Promise<{ started: boolean; error: string | null }> {
  const provider = session.provider as LLMProvider;

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    preparing: true,
    connection: ws,
    userId,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  const clientOptions = (data.options ?? {}) as AnyRecord;
  const command = typeof data.content === 'string' ? data.content : '';

  // The settings page's "new session defaults" answer how a *new* chat runs
  // when the client leaves the choice open. They must not reach a session that
  // already recorded a choice: automation often sends no model at all, and
  // letting the defaults through here would overwrite what the user picked the
  // last time they were in this session.
  //
  // Precedence per field: the client's own value, then the session's recorded
  // value, then the saved default. A recorded `default` is a real answer — the
  // user explicitly chose the provider default — so only a missing record falls
  // through to the saved default.
  const chatDefaults = resolveChatDefaults(provider, userId, clientOptions, dependencies);
  const recordedModel = session.model?.trim() || null;
  const recordedEffort = session.effort?.trim() || null;
  const explicitDefaults = clientOptions.explicitModelAndEffort === true;
  const explicitModel = readExplicitOption(clientOptions.model, explicitDefaults, Boolean(chatDefaults.model));
  const hasProviderHistory = Boolean(session.provider_session_id || session.jsonl_path);
  let importedModel: string | null = null;
  if (!explicitModel && !recordedModel && hasProviderHistory) {
    try {
      const importedSelection = await providerModelsService.resolveSessionModel(provider, { sessionId });
      if (importedSelection.source !== 'default') importedModel = importedSelection.model;
    } catch (error) {
      console.warn('Could not read the existing session model:', error);
    }
  }
  const resolvedModel = explicitModel ?? recordedModel ?? importedModel ?? (hasProviderHistory ? null : chatDefaults.model);
  const explicitEffort = readExplicitOption(clientOptions.effort, explicitDefaults, Boolean(chatDefaults.effort));
  const savedEffort = hasProviderHistory ? null : chatDefaults.effort;
  let resolvedEffort = explicitEffort ?? recordedEffort ?? savedEffort;
  if (!explicitEffort && !recordedEffort && savedEffort) {
    // The saved default was chosen against the provider, not this model. Keep it
    // only when the resolved model lists that level; otherwise send and record
    // no effort rather than one the runtime cannot honor.
    const supportedEfforts = await readModelEffortLevels(provider, resolvedModel);
    if (supportedEfforts && !supportedEfforts.has(savedEffort)) {
      resolvedEffort = null;
    }
  }

  const wasCancelled = () => run.execution === 'cancelled';
  if (wasCancelled()) {
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
    return { started: true, error: null };
  }

  const uniqueAttachments = readVerifiedAttachments(clientOptions);

  // The provider runtimes receive the stable app session id. When their
  // CLI/SDK needs the provider-native id for resume, they resolve it from the
  // session row themselves (sessionsService.resolveProviderSessionId).
  // Brand-new sessions have no provider id yet, so the runtime starts fresh
  // and announces one, which the gateway writer captures and maps back to the
  // app session id.
  const runtimeOptions: AnyRecord = {
    ...clientOptions,
    // The same precedence the row above recorded, so the turn runs with what
    // the session actually holds rather than the saved default for new chats.
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...extraRuntimeOptions,
    // Attachments are re-validated server-side: only direct children of the
    // global upload store may reach provider runtimes or their file tools.
    attachments: uniqueAttachments,
    images: uniqueAttachments.filter(isImageAttachmentDescriptor),
    files: uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
    sessionId,
    cwd: clientOptions.cwd ?? session.project_path ?? undefined,
    projectPath: session.project_path ?? clientOptions.projectPath,
  };

  let failure: string | null = null;
  try {
    // Record what this turn runs with so reopening the session later restores the
    // same model, reasoning effort and permission mode, and so the resume path
    // has a session-scoped model answer to use. A failed write only costs that
    // restore, so it never fails the turn.
    try {
      providerModelsService.recordSessionSelection(provider, sessionId, runtimeOptions);
    } catch (error) {
      console.error('Failed to record the session selection:', error);
    }
    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    await beforeRun?.(run);
    if (!wasCancelled()) {
      run.execution = 'running';
      await dependencies.runtime.run(provider, command, runtimeOptions, run.writer);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
  } finally {
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    chatRunRegistry.completeRunIfCurrent(run, wasCancelled() ? { exitCode: 0, aborted: true } : { exitCode: 1 });
  }

  return { started: true, error: failure };
}

/**
 * Reports a `chat.side_question` refusal to the asking socket only, in the
 * same `kind` other side-question events use, so the client does not need a
 * second error shape for "this side question never started".
 *
 * `sideQuestion` carries the existing row on a duplicate id, so the asker
 * upserts its real state instead of marking a good answer failed.
 */
function sendSideQuestionError(
  ws: WebSocket,
  sessionId: string,
  sideQuestionId: string,
  error: string,
  sideQuestion?: SideQuestion,
): void {
  const event: SideQuestionEvent = {
    kind: 'side_question',
    sessionId,
    sideQuestionId,
    phase: 'error',
    error,
    sideQuestion,
    timestamp: new Date().toISOString(),
  };
  sendJson(ws, event);
}

/**
 * A side question's whole text sits in a service-memory row for as long as
 * the session lives, and every character of it broadcasts to every connected
 * tab on `started`. No model takes an input anywhere near this large either,
 * so refusing past it costs nothing a real question would ever hit.
 */
const MAX_SIDE_QUESTION_LENGTH = 100_000;

/**
 * Handles `chat.side_question`: asks a question on the side while a turn
 * runs, or while only background work runs. Unlike `chat.send`, it never
 * calls `chatRunRegistry.startRun`, so it never competes with (or waits
 * behind) the session's main turn.
 *
 * The provider-native session id and project path come from the session row,
 * never from the client; only the question, its id and the model come from
 * the frame.
 */
function handleChatSideQuestion(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
): void {
  const sideQuestionId = typeof data.sideQuestionId === 'string' ? data.sideQuestionId : '';
  const idLooksValid = SIDE_QUESTION_ID_PATTERN.test(sideQuestionId);
  const rawSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';

  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.side_question');
  if (!resolved) {
    // resolveSendTarget already sent its own protocol_error; a valid-looking
    // id additionally gets the side-question-shaped refusal the client reads
    // to clear a pending pair it drew optimistically.
    if (idLooksValid) {
      sendSideQuestionError(ws, rawSessionId, sideQuestionId, 'chat.side_question could not be started for that session.');
    }
    return;
  }

  const { sessionId, session, provider } = resolved;

  if (!idLooksValid) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'sideQuestionId must be 1 to 100 characters of [A-Za-z0-9_-].');
    return;
  }

  if (!providerCapabilitiesService.getProviderCapabilities(provider).supportsSideQuestions) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, `Provider "${provider}" has no side questions.`);
    return;
  }

  const question = typeof data.question === 'string' ? data.question.trim() : '';
  if (!question) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question requires a non-empty question.');
    return;
  }

  if (question.length > MAX_SIDE_QUESTION_LENGTH) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `chat.side_question question must be at most ${MAX_SIDE_QUESTION_LENGTH} characters.`,
    );
    return;
  }

  // Looked up across every session, not just this one, so a duplicate from
  // another session is refused instead of leaking into it. The existing
  // question is only attached to the refusal when it belongs to the asker's
  // own session — never leak another session's question to this one.
  const existing = sideQuestionsService.getById(sideQuestionId);
  if (existing) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      'A side question with that id already exists.',
      existing.sessionId === sessionId ? existing : undefined,
    );
    return;
  }

  // Checked here, not inside `ask`, so the refusal stays asker-only like
  // every other pre-start refusal above — `ask`'s own notify broadcasts to
  // every tab, which is right once a question has actually started, not for
  // one that never will. A slot frees as soon as `ask` settles or `dismiss`
  // removes a running question (both delete from the service's `controllers`
  // that `countRunning` reads).
  if (sideQuestionsService.countRunning(sessionId) >= MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `No more than ${MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION} side questions can run at once in a session.`,
    );
    return;
  }

  const options = (data.options ?? {}) as AnyRecord;
  const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;

  // Not awaited: the frame is accepted as soon as the question is admitted,
  // and the answer streams in through started/delta/done/error broadcasts.
  // `ask` resolves on every runtime/provider failure (an `error` outcome),
  // but a DB error inside it (create/appendAnswer/finish/getById) still
  // rejects the promise; without this `.catch` that is an unhandled
  // rejection, and Node 26 exits the whole process on one of those — every
  // session on the server would go down for one bad `chat.side_question` frame.
  sideQuestionsService
    .ask(
      {
        sessionId,
        provider,
        providerSessionId: session.provider_session_id,
        projectPath: session.project_path,
        sideQuestionId,
        question,
        model,
      },
      dependencies.runtime,
    )
    .catch((error: unknown) => {
      console.error('[Chat] side question "ask" rejected unexpectedly', { sessionId, sideQuestionId, error });
      sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question failed unexpectedly.');
    });
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    // `null` is meaningful: the edited turn was the first prompt, so the
    // conversation starts over instead of resuming.
    rewinds
      ? {}
      : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
    async (run) => {
      // Emitted through the run's writer so it is sequenced and replayed like
      // any other event — a second tab watching this session has to truncate
      // too.
      //
      // Before the rewind, not after it. A rewind that has to branch spawns a
      // process and waits on a JSON-RPC round trip, and holding the frame
      // until that came back left the message the user had just edited away
      // sitting on screen for about a second — the very flicker this feature
      // exists to avoid. Announcing first is safe because a rewind that fails
      // still ends the run, and the terminal `complete` makes every client
      // re-read the transcript, which puts back anything that turned out not
      // to have been replaced after all.
      run.writer.send({
        kind: 'history_truncated',
        provider,
        sessionId,
        anchorId,
      });

      // Nothing precedes an edited first prompt, so the run starts a new
      // provider session. The row follows it when it announces its id.
      run.replacesProviderSession = !rewinds && resumeThroughId === null;

      if (rewinds) {
        try {
          await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendProtocolError(ws, 'EDIT_REWIND_FAILED', `Could not rewind the conversation: ${message}`, sessionId);
          // Ends the run before the provider is asked to continue a
          // conversation that was not rewound after all.
          throw error;
        }
      }
    },
  );
}

// The id a steered message is tracked by becomes its transcript uuid, so it has
// to be one.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Handles `chat.steer`: delivers a message into the session's running turn
 * instead of starting a new one. The model reads it at its next tool-call
 * boundary and carries on; the provider echoes it on the run's stream at that
 * moment, which is how every attached tab learns it was read. The sender gets
 * `chat_steer_accepted` once the provider has taken it.
 *
 * Refused with `STEER_UNAVAILABLE` (naming the `messageId`) when no turn can
 * take it: the run has ended, its turn has already been reported complete, or
 * the provider cannot write into a running turn. The client then sends the
 * message the ordinary way, so nothing typed is lost to the race.
 */
async function handleChatSteer(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.steer');
  if (!resolved) {
    return;
  }

  const { sessionId, provider } = resolved;
  const requestedId = typeof data.messageId === 'string' ? data.messageId.trim() : '';
  const messageId = UUID_PATTERN.test(requestedId) ? requestedId : randomUUID();
  const content = typeof data.content === 'string' ? data.content : '';
  const clientOptions = (data.options ?? {}) as AnyRecord;
  const attachments = readVerifiedAttachments(clientOptions);

  if (!content.trim() && attachments.length === 0) {
    sendProtocolError(ws, 'MESSAGE_REQUIRED', 'chat.steer requires a message.', sessionId, { messageId });
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  const steered = run?.status === 'running'
    ? await dependencies.runtime.steer(provider, sessionId, content, {
      images: attachments.filter(isImageAttachmentDescriptor),
      files: attachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
      messageId,
    })
    : false;

  if (!steered) {
    sendProtocolError(
      ws,
      'STEER_UNAVAILABLE',
      `Session "${sessionId}" has no running turn to send the message into.`,
      sessionId,
      { messageId },
    );
    return;
  }

  // Tells the sender the message is on its way into the turn. From here it is
  // the run's: the echo when Claude reads it, or the run ending without it.
  sendJson(ws, {
    kind: 'chat_steer_accepted',
    sessionId,
    messageId,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Handles `chat.abort`: cancels the run for one app session and emits the
 * terminal `complete` on its behalf (runtimes skip their own complete for
 * aborted runs, and the registry drops any duplicate).
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  if (!run || run.status !== 'running') {
    sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
    return;
  }

  if (run.execution !== 'running') {
    run.execution = 'cancelled';
    return;
  }

  const success = await dependencies.runtime.abort(run.provider, sessionId);

  // Scoped to the run that was stopped: a stop can take a round trip, and a
  // new run of the session may have started by the time it returns.
  chatRunRegistry.completeRunIfCurrent(run, {
    exitCode: success ? 0 : 1,
    aborted: true,
  });
}

/**
 * Handles `chat.stop-task`: stops one background task of a session — an
 * agent, a workflow or a backgrounded command that is still going after its
 * turn ended. Unlike `chat.abort` there is no run to consult: the task lives
 * in the provider's held process, which is the only thing that can stop it.
 * The provider then reports the task as stopped on the session's stream, so
 * nothing is echoed back here on success.
 */
async function handleChatStopTask(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.stop-task requires a sessionId.');
    return;
  }

  const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
  if (!taskId) {
    sendProtocolError(ws, 'TASK_ID_REQUIRED', 'chat.stop-task requires a taskId.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  let stopped: boolean;
  try {
    stopped = await dependencies.runtime.stopBackgroundTask(
      session.provider as LLMProvider,
      sessionId,
      taskId,
    );
  } catch (error) {
    // The stop did not take (task still running, or the CLI could not be reached): say so instead of leaving the ✕ silent.
    console.warn(`[chat] Stopping background task ${taskId} of ${sessionId} failed:`, error);
    sendProtocolError(ws, 'TASK_STOP_FAILED', error instanceof Error ? error.message : String(error), sessionId, { taskId });
    return;
  }
  if (!stopped) {
    sendProtocolError(
      ws,
      'NO_SUCH_TASK',
      `Session "${sessionId}" has no running background task "${taskId}".`,
      sessionId,
      // Names the task so the client can settle a chip whose end it missed.
      { taskId },
    );
  }
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;

    const run = chatRunRegistry.getRun(sessionId);
    const isProcessing = chatRunRegistry.isProcessing(sessionId);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    // A session whose turn ended but whose background work is still going
    // keeps producing events through the same writer (task progress, the
    // turn the CLI pushes when a task reports), so a tab opened during that
    // work attaches too; the registry keeps the run while the work lasts.
    if (isProcessing || dependencies.runtime.hasBackgroundWork(sessionId)) {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      lastSeq: run?.lastSeq ?? 0,
      pendingPermissions,
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (isProcessing) {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq)) {
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options? }
 * - `chat.side_question`       { sessionId, sideQuestionId, question, options?: { model? } }
 * - `chat.steer`               { sessionId, messageId, content, options? }
 * - `chat.abort`               { sessionId }
 * - `chat.stop-task`           { sessionId, taskId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `chat_steer_accepted`, `session_upserted`,
 * `loading_progress`, `protocol_error`, `side_question`).
 */
/**
 * Runs a turn for a session with no client attached.
 *
 * Used by scheduled messages, which fire from a timer: there is no socket to
 * report errors to and no audience to stream to. The run is registered exactly
 * like an interactive one, so anyone who opens the session while it is going
 * subscribes and replays it from the start, and the session shows as busy
 * everywhere in the meantime.
 *
 * Resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ started: boolean; error: string | null }> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  const activeRun = chatRunRegistry.getRun(input.sessionId);
  if (activeRun && activeRun.status === 'running') {
    if (!input.interruptActiveRun || activeRun.execution !== 'running') {
      return { started: false, error: 'A run was already in progress for this session.' };
    }
    // Same shape as `chat.abort`: cancel the provider run and emit the
    // terminal `complete` on its behalf, so every watching client sees the
    // interrupted run end before this turn's stream begins. The interrupted
    // run's own dispatch settles later through completeRunIfCurrent, which is
    // scoped to that run and cannot touch the one started here.
    const aborted = await dependencies.runtime.abort(activeRun.provider, input.sessionId);
    chatRunRegistry.completeRunIfCurrent(activeRun, {
      exitCode: aborted ? 0 : 1,
      aborted: true,
    });
  }

  return dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
    dependencies,
  );
}

export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      switch (messageType) {
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.side_question':
          handleChatSideQuestion(ws, data, dependencies);
          return;
        case 'chat.steer':
          await handleChatSteer(ws, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.stop-task':
          await handleChatStopTask(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
  });
}
