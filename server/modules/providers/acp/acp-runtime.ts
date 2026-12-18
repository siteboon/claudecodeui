/*
 * Portions inspired by T3 Code's ACP provider (MIT).
 * Copyright (c) 2025 Ping Labs, Inc.
 */
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';

import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  LLMProvider,
  NormalizedMessage,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, errorMessage } from '@/shared/utils.js';

import { AcpJsonRpcClient, type JsonRpcMessage } from './acp-json-rpc.client.js';
import type { AcpSessionResult, AcpSessionUpdate } from './acp.types.js';

export type AcpProviderPreset = {
  provider: LLMProvider;
  command(): string;
  args: string[];
  minimumVersion?: string;
  assertAvailable?(): Promise<void>;
  mapPermissionMode?(mode: unknown): { modeId: string; autoApprove: boolean };
  mapConfigOptions?(model: unknown, effort: unknown): { model?: string; effort?: string };
  spawnProcess?(command: string, args: string[], options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ['pipe', 'pipe', 'pipe'];
  }): ChildProcess;
  updateModels?(values: Array<{ value: string; label: string }>, selected?: string): void;
  /** Test hook: overrides transcript persistence. */
  appendTranscript?(sessionId: string, message: NormalizedMessage): Promise<void>;
  /** Test hook: overrides the post-settle continuation deadline. */
  postSettleTimeoutMs?: number;
};

type Approval = {
  runId: string;
  requestId: string;
  sessionId: string;
  toolName: string;
  input: unknown;
  resolve(decision: ProviderPermissionDecision): void;
};

type ActiveRun = {
  client: AcpJsonRpcClient;
  providerSessionId: string | null;
  cancel(): void;
};

const pendingApprovals = new Map<string, Approval>();
const activeRuns = new Map<string, ActiveRun>();
const transcriptQueues = new Map<string, Promise<void>>();
const POST_SETTLE_TIMEOUT_MS = 30 * 60 * 1000;

const record = (value: unknown): AnyRecord => value && typeof value === 'object' && !Array.isArray(value)
  ? value as AnyRecord
  : {};

const contentText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(contentText).filter(Boolean).join('\n');
  const value = record(content);
  return typeof value.text === 'string' ? value.text : '';
};

export function normalizeAcpUpdate(
  provider: LLMProvider,
  sessionId: string,
  update: AcpSessionUpdate,
): NormalizedMessage[] {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return contentText(update.content) ? [createNormalizedMessage({
        kind: 'stream_delta', content: contentText(update.content), sessionId, provider,
      })] : [];
    case 'agent_thought_chunk':
      return contentText(update.content) ? [createNormalizedMessage({
        kind: 'thinking', content: contentText(update.content), sessionId, provider,
      })] : [];
    case 'tool_call':
      return [createNormalizedMessage({
        kind: 'tool_use',
        toolId: update.toolCallId,
        toolName: update.title || update.kind || 'tool',
        toolInput: update.rawInput,
        status: update.status,
        sessionId,
        provider,
      })];
    case 'tool_call_update': {
      const terminal = update.status === 'completed' || update.status === 'failed';
      if (!terminal && update.rawInput === undefined) return [];

      const output = update.rawOutput ?? update.content;
      const outputContent = contentText(output) || (output === undefined ? '' : JSON.stringify(output) ?? '');
      const updatedToolName = update.title || update.kind;
      const common = {
        toolId: update.toolCallId,
        ...(updatedToolName ? { toolName: updatedToolName } : {}),
        toolInput: update.rawInput,
        status: update.status,
        sessionId,
        provider,
      };
      if (!terminal) return [createNormalizedMessage({ ...common, kind: 'tool_use' })];
      return [
        // Settle the card's own status first: a card that last reported
        // in_progress keeps showing Running even after its result arrives.
        createNormalizedMessage({ toolId: update.toolCallId, status: update.status, sessionId, provider, kind: 'tool_use' }),
        createNormalizedMessage({
          ...common,
          kind: 'tool_result',
          content: outputContent,
          isError: update.status === 'failed',
          toolUseResult: output,
        }),
      ];
    }
    case 'usage_update': {
      const usage = record(update.usage);
      const used = Number(update.used ?? usage.used ?? 0);
      const total = Number(update.size ?? usage.size ?? usage.contextWindow ?? 0);
      return [createNormalizedMessage({
        kind: 'status', text: 'token_budget',
        // ACP usage_update is a context-window snapshot, not billable turn usage.
        tokenBudget: { used, total },
        sessionId, provider,
      })];
    }
    case 'session_info_update':
      return [createNormalizedMessage({
        kind: 'status', text: 'session_info', context: update, sessionId, provider,
      })];
    case 'plan':
      return [createNormalizedMessage({
        kind: 'status', text: 'plan', context: update, sessionId, provider,
      })];
    default:
      return [];
  }
}

export function extractAcpModels(result: AcpSessionResult, preset: AcpProviderPreset): void {
  const direct = result.models?.availableModels ?? [];
  const modelConfig = result.configOptions?.find((entry) => entry.id === 'model');
  const values = direct.map((entry) => ({
    value: entry.modelId || '', label: entry.name || entry.modelId || '',
  })).filter((entry) => entry.value);
  for (const option of modelConfig?.options ?? []) {
    if (option.value && !values.some((entry) => entry.value === option.value)) {
      values.push({ value: option.value, label: option.name || option.value });
    }
  }
  preset.updateModels?.(values, result.models?.currentModelId ?? modelConfig?.currentValue);
}

export function createAcpRuntime(preset: AcpProviderPreset): IProviderRuntime {
  const provider = preset.provider;

  const permissions = {
    resolve(requestId: string, decision: ProviderPermissionDecision): void {
      pendingApprovals.get(requestId)?.resolve(decision);
    },
    listPending(sessionId: string): unknown[] {
      return [...pendingApprovals.values()].filter((entry) => entry.sessionId === sessionId).map((entry) => ({
        requestId: entry.requestId, sessionId: entry.sessionId, toolName: entry.toolName, input: entry.input,
      }));
    },
  };

  const runtime: IProviderRuntime = {
    permissions,
    async run(command, options, writer, context) {
      await preset.assertAvailable?.();
      const cwd = String(options.cwd ?? options.projectPath ?? process.cwd());
      const appSessionId = String(options.sessionId ?? '');
      const runId = randomUUID();
      const resumeSessionId = options.providerSessionId
        ? String(options.providerSessionId)
        : context.resolveProviderSessionId(options.sessionId as string | undefined) ?? '';
      const child = (preset.spawnProcess ?? spawn)(preset.command(), preset.args, {
        cwd,
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // Always drain stderr. It can contain large OAuth URLs and progress logs.
      child.stderr?.on('data', () => undefined);
      const client = new AcpJsonRpcClient(child);
      const persistTranscript = preset.appendTranscript ?? appendTranscript;
      let aborted = false;
      let failed = false;
      let processExitError: Error | null = null;
      let asyncError: Error | null = null;
      const contextBudget: { current: { used: number; total: number } | null } = { current: null };
      let settleWake: (() => void) | null = null;
      let runWritesTail: Promise<void> = Promise.resolve();
      const recordAsyncError = (error: unknown) => {
        const normalizedError = error instanceof Error ? error : new Error(String(error));
        if (!asyncError) asyncError = normalizedError;
        settleWake?.();
      };
      const runKey = appSessionId || runId;
      const active: ActiveRun = {
        client,
        providerSessionId: null,
        cancel() {
          aborted = true;
          if (active.providerSessionId) {
            try {
              client.notify('session/cancel', { sessionId: active.providerSessionId });
            } catch {
              // Stdin may already be closed when cancellation runs.
            }
          }
          child.kill();
          settleWake?.();
        },
      };
      activeRuns.set(runKey, active);
      let sessionId = resumeSessionId;
      let streamStarted = false;
      const pendingTools = new Set<string>();
      let sawBackgroundWork = false;
      let continuationReplyEnded = false;

      client.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted) {
          settleWake?.();
          return;
        }
        processExitError = new Error(`ACP process exited (${code ?? signal ?? 'unknown'})`);
        settleWake?.();
      });

      const persist = (targetSessionId: string, message: NormalizedMessage): Promise<void> => {
        const writePromise = enqueueTranscriptWrite(targetSessionId, message, persistTranscript);
        runWritesTail = runWritesTail.then(() => writePromise.catch(recordAsyncError));
        return writePromise;
      };

      const send = (message: NormalizedMessage): Promise<void> => {
        writer.send(message);
        return active.providerSessionId ? persist(active.providerSessionId, message) : Promise.resolve();
      };

      const handlePermission = async (message: JsonRpcMessage, params: AnyRecord) => {
        if (message.id === undefined) return;
        const optionsList = Array.isArray(params.options) ? params.options.map(record) : [];
        const allow = optionsList.find((entry) => entry.kind === 'allow_once' || entry.optionId === 'allow');
        const deny = optionsList.find((entry) => entry.kind === 'reject_once' || entry.optionId === 'deny');
        const mode = preset.mapPermissionMode?.(options.permissionMode) ?? { modeId: 'default', autoApprove: false };
        const select = (allowed: boolean) => {
          const selected = allowed ? allow : deny;
          client.respond(message.id!, selected?.optionId
            ? { outcome: { outcome: 'selected', optionId: selected.optionId } }
            : { outcome: 'cancelled' });
        };
        if (mode.autoApprove) {
          select(true);
          return;
        }
        const requestId = `${provider}:${appSessionId || sessionId}:${String(params.requestId ?? message.id)}:${randomUUID()}`;
        const toolCall = record(params.toolCall);
        const approval: Approval = {
          runId,
          requestId,
          sessionId: appSessionId || sessionId,
          toolName: String(toolCall.title ?? toolCall.kind ?? params.toolName ?? 'ACP tool'),
          input: toolCall.rawInput ?? params,
          resolve(decision) {
            pendingApprovals.delete(requestId);
            try {
              select(decision.allow);
            } catch (error) {
              if (!aborted) recordAsyncError(error);
            }
            void send(createNormalizedMessage({
              kind: decision.allow ? 'permission_resolved' : 'permission_cancelled',
              requestId, sessionId: appSessionId || sessionId, provider,
            })).catch(recordAsyncError);
          },
        };
        pendingApprovals.set(requestId, approval);
        await send(createNormalizedMessage({
          kind: 'permission_request', requestId, toolName: approval.toolName, input: approval.input,
          sessionId: appSessionId || sessionId, provider,
        }));
      };

      client.on('request', (message: JsonRpcMessage) => {
        const params = record(message.params);
        if (message.method === 'session/update') {
          const update = record(params.update) as AcpSessionUpdate;
          const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : null;
          if (toolId && (update.sessionUpdate === 'tool_call' || update.status === 'pending' || update.status === 'in_progress')) {
            pendingTools.add(toolId);
          }
          if (toolId && (update.status === 'completed' || update.status === 'failed')) pendingTools.delete(toolId);
          if (update.sessionUpdate === 'usage_update') {
            const updateUsage = record(update.usage);
            contextBudget.current = {
              used: Number(update.used ?? updateUsage.used ?? 0),
              total: Number(update.size ?? updateUsage.size ?? updateUsage.contextWindow ?? 0),
            };
          }
          if (sawBackgroundWork && update.sessionUpdate === 'usage_update') continuationReplyEnded = true;
          if (sawBackgroundWork) settleWake?.();
          for (const normalized of normalizeAcpUpdate(provider, appSessionId || sessionId, update)) {
            void send(normalized).catch(recordAsyncError);
          }
          return;
        }
        if (message.method === 'session/request_permission') {
          void handlePermission(message, params).catch(recordAsyncError);
          return;
        }
        if (message.method === 'fs/read_text_file' && message.id !== undefined) {
          let target: string;
          try {
            target = safeWorkspacePath(cwd, String(params.path ?? ''));
          } catch (error) {
            client.respondError(message.id, -32602, errorMessage(error));
            return;
          }
          void readFile(target, 'utf8').then(
            (content) => client.respond(message.id!, { content }),
            (error) => client.respondError(message.id!, -32603, errorMessage(error)),
          );
          return;
        }
        if (message.method === 'fs/write_text_file' && message.id !== undefined) {
          let target: string;
          try {
            target = safeWorkspacePath(cwd, String(params.path ?? ''));
          } catch (error) {
            client.respondError(message.id, -32602, errorMessage(error));
            return;
          }
          void writeFile(target, String(params.content ?? ''), 'utf8').then(
            () => client.respond(message.id!, null),
            (error) => client.respondError(message.id!, -32603, errorMessage(error)),
          );
          return;
        }
        if (message.id !== undefined) client.respondError(message.id, -32601, `Unsupported ACP request: ${message.method}`);
      });

      try {
        await client.call('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
          clientInfo: { name: 'CloudCLI', version: process.env.npm_package_version ?? '0.0.0' },
        }, 90_000);
        const setup = await client.call(sessionId ? 'session/resume' : 'session/new', {
          ...(sessionId ? { sessionId } : {}), cwd,
          mcpServers: Array.isArray(options.mcpServers) ? options.mcpServers : [],
        }, 120_000) as AcpSessionResult;
        sessionId = setup.sessionId || sessionId;
        if (!sessionId) throw new Error('ACP agent did not return a sessionId');
        active.providerSessionId = sessionId;
        writer.setSessionId?.(sessionId);
        extractAcpModels(setup, preset);
        await send(createNormalizedMessage({
          kind: 'session_created', newSessionId: sessionId, sessionId, provider,
        }));
        await persist(sessionId, createNormalizedMessage({
          kind: 'text', role: 'user', content: command, sessionId, provider,
        }));

        const mapped = preset.mapPermissionMode?.(options.permissionMode);
        const availableModeIds = new Set(setup.modes?.availableModes?.flatMap((mode) => mode.id ? [mode.id] : []) ?? []);
        if (mapped && availableModeIds.has(mapped.modeId)) {
          await client.call('session/set_mode', { sessionId, modeId: mapped.modeId }, 30_000);
        }
        const config = preset.mapConfigOptions?.(options.model, options.effort) ?? {
          model: options.model === 'default' ? undefined : options.model as string | undefined,
          effort: options.effort === 'default' ? undefined : options.effort as string | undefined,
        };
        const availableConfigIds = new Set(setup.configOptions?.flatMap((option) => option.id ? [option.id] : []) ?? []);
        await setConfigOption(client, sessionId, availableConfigIds, 'model', config.model);
        await setConfigOption(client, sessionId, availableConfigIds, 'thought_level', config.effort);
        const result = record(await client.call('session/prompt', {
          sessionId, prompt: [{ type: 'text', text: command }],
        }, 30 * 60 * 1000));
        const usage = record(result.usage);
        if (Object.keys(usage).length > 0) {
          const inputTokens = Number(usage.inputTokens ?? 0);
          const outputTokens = Number(usage.outputTokens ?? 0);
          const cachedReadTokens = Number(usage.cachedReadTokens ?? 0);
          const cachedWriteTokens = Number(usage.cachedWriteTokens ?? 0);
          const billableTokens = Number(usage.totalTokens ?? inputTokens + outputTokens);
          await send(createNormalizedMessage({
            kind: 'status', text: 'token_budget', sessionId: appSessionId || sessionId, provider,
            tokenBudget: {
              // Keep the latest context-window snapshot when available so billable
              // turn usage does not replace the displayed context usage counter.
              used: contextBudget.current ? contextBudget.current.used : billableTokens,
              total: contextBudget.current ? contextBudget.current.total : 0,
              totalTokens: billableTokens,
              inputTokens, outputTokens, cacheReadTokens: cachedReadTokens,
              cacheCreationTokens: cachedWriteTokens, cacheTokens: cachedReadTokens + cachedWriteTokens,
              thoughtTokens: Number(usage.thoughtTokens ?? 0),
              breakdown: { input: inputTokens, output: outputTokens },
            },
          }));
        }
        if (pendingTools.size > 0 && !aborted) {
          sawBackgroundWork = true;
          await waitForPostSettleContinuation(
            () => pendingTools.size === 0 && continuationReplyEnded,
            () => aborted,
            (wake) => { settleWake = wake; },
            () => processExitError ?? asyncError,
            preset.postSettleTimeoutMs,
          );
        }
        await runWritesTail;
        if (!aborted && asyncError) throw asyncError;
        streamStarted = true;
        writer.send(createNormalizedMessage({ kind: 'stream_end', sessionId: appSessionId || sessionId, provider }));
      } catch (error) {
        failed = true;
        if (!aborted) {
          await send(createNormalizedMessage({
            kind: 'error', content: errorMessage(error), sessionId: appSessionId || sessionId, provider,
          })).catch(() => undefined);
          throw error;
        }
      } finally {
        settleWake = null;
        if (activeRuns.get(runKey) === active) activeRuns.delete(runKey);
        if (sessionId && activeRuns.get(sessionId) === active) activeRuns.delete(sessionId);
        for (const [id, approval] of pendingApprovals) {
          if (approval.runId === runId) pendingApprovals.delete(id);
        }
        client.close();
        if (!child.killed) child.kill();
        if (!aborted) writer.send(createCompleteMessage({
          provider, sessionId: appSessionId || sessionId, exitCode: failed ? 1 : 0,
        }));
        if (!streamStarted) writer.send(createNormalizedMessage({
          kind: 'stream_end', sessionId: appSessionId || sessionId, provider,
        }));
      }
    },
    async abort(sessionId) {
      const active = activeRuns.get(sessionId) ?? [...activeRuns.values()].find((entry) => entry.providerSessionId === sessionId);
      if (!active) return false;
      active.cancel();
      return true;
    },
  };
  return runtime;
}

async function setConfigOption(
  client: AcpJsonRpcClient,
  sessionId: string,
  availableConfigIds: ReadonlySet<string>,
  configId: string,
  value: unknown,
): Promise<void> {
  if (!availableConfigIds.has(configId) || typeof value !== 'string' || !value.trim()) return;
  await client.call('session/set_config_option', { sessionId, configId, value }, 30_000);
}

function safeWorkspacePath(cwd: string, requested: string): string {
  const root = path.resolve(cwd);
  const target = path.resolve(root, requested);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error('ACP file request is outside the workspace');
  return target;
}

function transcriptPath(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(os.homedir(), '.cloudcli', 'acp-sessions', `${safe}.jsonl`);
}

function enqueueTranscriptWrite(
  sessionId: string,
  message: NormalizedMessage,
  writerFn: (sessionId: string, message: NormalizedMessage) => Promise<void>,
): Promise<void> {
  const previous = transcriptQueues.get(sessionId) ?? Promise.resolve();
  const next = previous.then(() => writerFn(sessionId, message));
  const tail = next.then(
    () => undefined,
    () => undefined,
  ).finally(() => {
    if (transcriptQueues.get(sessionId) === tail) {
      transcriptQueues.delete(sessionId);
    }
  });
  transcriptQueues.set(sessionId, tail);
  return next;
}

async function appendTranscript(sessionId: string, message: NormalizedMessage): Promise<void> {
  const filePath = transcriptPath(sessionId);
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(message)}\n`, 'utf8');
}

async function waitForPostSettleContinuation(
  done: () => boolean,
  isAborted: () => boolean,
  register: (wake: () => void) => void,
  getError: () => Error | null,
  timeoutMs = POST_SETTLE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done() && !isAborted() && Date.now() < deadline) {
    const beforeWaitError = getError();
    if (beforeWaitError) throw beforeWaitError;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(30_000, remainingMs));
      register(() => { clearTimeout(timer); resolve(); });
    });
    const afterWaitError = getError();
    if (afterWaitError) throw afterWaitError;
  }
  if (!done() && !isAborted()) {
    const finalError = getError();
    if (finalError) throw finalError;
    throw new Error('ACP post-settle continuation timed out');
  }
}

export const acpTranscript = { path: transcriptPath };
