import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';

import { getConnection, sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import { broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { buildSessionForkContext } from '@/modules/providers/services/session-fork-context.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import type { LLMProvider, SessionForkOptions } from '@/shared/index.js';
import { AppError } from '@/shared/index.js';

function readSource(sessionId: string) {
  const source = sessionsDb.getSessionById(sessionId);
  if (!source) throw new AppError('Session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  if (!source.project_path) throw new AppError('The source needs a project.', { code: 'PROJECT_PATH_REQUIRED', statusCode: 400 });
  return source;
}

// Clearing/replacing context changes its identity even if a provider later
// reuses an id. Names, models and indexer-filled paths are not generations.
function readSourceGeneration(sessionId: string): string {
  const source = readSource(sessionId);
  return JSON.stringify([
    source.provider, source.provider_session_id, source.project_path,
    sessionsDb.getClearedContextSegments(sessionId).map((segment) => [segment.providerSessionId, segment.clearedAt]),
  ]);
}

// These readers parse jsonl_path, then await subagent/enrichment reads. Bind
// the final snapshot to that file across the await; shared SQLite stores must
// not use a file stamp that would also change for unrelated sessions.
function readTranscriptRevision(sessionId: string): string | null {
  const source = readSource(sessionId);
  if ((source.provider !== 'claude' && source.provider !== 'codex') || !source.jsonl_path) return null;
  try {
    const stat = statSync(source.jsonl_path, { bigint: true });
    return JSON.stringify([source.jsonl_path, stat.dev.toString(), stat.ino.toString(), stat.size.toString(), stat.mtimeNs.toString()]);
  } catch {
    throw new AppError('The source transcript changed or is unavailable. Refresh the preview before forking.', { code: 'FORK_SOURCE_CHANGED', statusCode: 409 });
  }
}

function assertIdleNow(sessionId: string, provider: LLMProvider, externalBusy = false) {
  const background = providerRegistry.resolveProvider(provider).runtime.listBackgroundWork?.() ?? [];
  if (externalBusy || chatRunRegistry.isProcessing(sessionId) || background.some((entry) => entry.sessionId === sessionId)) {
    throw new AppError('Wait for the source session to finish before copying its context.', { code: 'FORK_SOURCE_BUSY', statusCode: 409 });
  }
}

async function assertIdle(sessionId: string, provider: LLMProvider) {
  // The status service also maps external Claude CLI activity to app ids.
  const externalBusy = provider === 'claude' && (await sessionsService.listRunningSessions())
    .some((entry) => entry.sessionId === sessionId);
  assertIdleNow(sessionId, provider, externalBusy);
}

async function readForkContext(sessionId: string, options: SessionForkOptions, bypassCache = false) {
  const source = readSource(sessionId);
  const history = await sessionsService.fetchHistory(sessionId, { limit: null, bypassCache });
  // Clearing context is deliberate; a fork must not revive the retired part.
  let lastClear = -1;
  history.messages.forEach((message, index) => { if (message.contextCleared) lastClear = index; });
  const messages = history.messages.slice(lastClear + 1);
  if (options.upToAnchorId) {
    const cut = messages.findIndex((message) => message.transcriptAnchorId === options.upToAnchorId);
    if (cut < 0) throw new AppError('The fork point is no longer available.', { code: 'FORK_ANCHOR_NOT_FOUND', statusCode: 409 });
    messages.splice(cut + 1);
  }
  return buildSessionForkContext(messages, sessionId, source.custom_name || 'Session');
}

/** Providers routes use this to keep native forks and portable draft forks behind one action. */
export const sessionForkService = {
  async preview(sessionId: string, options: SessionForkOptions) {
    const source = readSource(sessionId);
    const sourceProvider = source.provider as LLMProvider;
    const targetProvider = options.targetProvider ?? sourceProvider;
    const target = providerRegistry.resolveProvider(targetProvider);
    const capabilities = providerCapabilitiesService.getProviderCapabilities(targetProvider);
    const native = targetProvider === sourceProvider && Boolean(target.fork) && capabilities.supportsSessionForking;
    const catalog = await providerModelsService.getProviderModels(targetProvider);
    let sourceModel = targetProvider === sourceProvider ? source.model : null;
    // Known explicit choices need no transcript lookup. Historical models that
    // are no longer in the catalog must still be checked against the source.
    if (targetProvider === sourceProvider && !sourceModel
      && (!options.model || !catalog.OPTIONS.some((entry) => entry.value === options.model))) {
      sourceModel = (await providerModelsService.resolveSessionModel(sourceProvider, { sessionId })).model;
    }
    const inheritedModel = sourceModel && (native || catalog.OPTIONS.some((entry) => entry.value === sourceModel)) ? sourceModel : null;
    const model = options.model ?? inheritedModel ?? catalog.DEFAULT;
    if (!model || (!catalog.OPTIONS.some((entry) => entry.value === model) && !(native && model === sourceModel))) {
      throw new AppError('Choose a model available for the target agent.', { code: 'INVALID_FORK_MODEL', statusCode: 400 });
    }
    const inheritedMode = targetProvider === sourceProvider && source.permission_mode
      && capabilities.permissionModes.includes(source.permission_mode) ? source.permission_mode : null;
    const permissionMode = options.permissionMode
      ?? inheritedMode
      ?? capabilities.defaultPermissionMode;
    if (!capabilities.permissionModes.includes(permissionMode)) {
      throw new AppError('Choose a permission mode supported by the target agent.', { code: 'INVALID_PERMISSION_MODE', statusCode: 400 });
    }
    const selection = { targetProvider, model, permissionMode };
    if (native) return { ...selection, mode: 'native' as const, contextText: '', truncated: false, messageCount: 0, historyDigest: null };

    await assertIdle(sessionId, sourceProvider);
    const context = await readForkContext(sessionId, options);
    if (!context.messageCount) throw new AppError('This session has no transferable messages yet.', { code: 'FORK_SOURCE_NOT_READY', statusCode: 409 });
    await assertIdle(sessionId, sourceProvider);
    return { ...selection, mode: 'context' as const, ...context };
  },

  async fork(sessionId: string, options: SessionForkOptions, userId?: number) {
    // Preserve the original endpoint's behavior for all existing clients.
    if (!options.targetProvider && !options.model && !options.permissionMode && options.contextText === undefined) {
      return sessionsService.forkSessionById(sessionId, options);
    }
    const sourceGeneration = readSourceGeneration(sessionId);
    const sourceRun = chatRunRegistry.getRun(sessionId);
    const sourceSequence = sourceRun?.lastSeq;
    const preview = await sessionForkService.preview(sessionId, options);
    if (preview.mode === 'native') {
      return sessionsService.forkSessionById(sessionId, { ...options, model: preview.model, permissionMode: preview.permissionMode });
    }
    if (!Number.isSafeInteger(userId) || Number(userId) <= 0) {
      throw new AppError('Authentication is required to save a fork draft.', { code: 'UNAUTHORIZED', statusCode: 401 });
    }
    if (options.expectedHistoryDigest && options.expectedHistoryDigest !== preview.historyDigest) {
      throw new AppError('The source changed. Refresh the context preview before forking.', { code: 'FORK_SOURCE_CHANGED', statusCode: 409 });
    }
    const text = options.contextText ?? preview.contextText;
    if (!text.trim() || text.length > 40_000) {
      throw new AppError('The context draft must contain between 1 and 40,000 characters.', { code: 'INVALID_FORK_CONTEXT', statusCode: 400 });
    }
    const source = readSource(sessionId);
    await assertIdle(sessionId, source.provider as LLMProvider);
    // A whole external turn may start and finish during the CLI scan. Read
    // authoritative history again after that wait, preserving edited text.
    const transcriptRevision = readTranscriptRevision(sessionId);
    // Joining an older in-flight cache load could return a snapshot from
    // before this revision was captured, even if the file is now stable.
    const currentContext = await readForkContext(sessionId, options, true);
    if (currentContext.historyDigest !== preview.historyDigest) {
      throw new AppError('The source changed. Refresh the context preview before forking.', { code: 'FORK_SOURCE_CHANGED', statusCode: 409 });
    }
    const forkSessionId = randomUUID();
    const sessionName = options.title?.trim() || `${source.custom_name?.trim() || 'Session'} (fork)`;
    getConnection().transaction(() => {
      assertIdleNow(sessionId, source.provider as LLMProvider);
      // No await may separate this check from the child/draft writes. In
      // particular, a clear or completed app turn during either read must win.
      // Evicting an unchanged retained run is not a history mutation.
      const currentRun = chatRunRegistry.getRun(sessionId);
      if (readSourceGeneration(sessionId) !== sourceGeneration
        || readTranscriptRevision(sessionId) !== transcriptRevision
        || (currentRun && currentRun !== sourceRun)
        || sourceRun?.lastSeq !== sourceSequence) {
        throw new AppError('The source changed. Refresh the context preview before forking.', { code: 'FORK_SOURCE_CHANGED', statusCode: 409 });
      }
      sessionsDb.createAppSession(forkSessionId, preview.targetProvider, source.project_path!, sessionName, {
        forkedFromSessionId: sessionId, model: preview.model, permissionMode: preview.permissionMode,
      });
      sessionDraftsDb.saveDraftText(userId!, forkSessionId, text);
    })();
    await broadcastSessionUpserted(forkSessionId).catch(() => {
      console.warn('[Fork] Session created; a sidebar refresh may be needed.');
    });
    return { sessionId: forkSessionId, provider: preview.targetProvider, projectPath: source.project_path!, sessionName, draftText: text };
  },
};
