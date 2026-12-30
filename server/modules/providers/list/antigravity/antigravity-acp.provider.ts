import { randomUUID } from 'node:crypto';

import Database from 'better-sqlite3';

import type { AnyRecord, NormalizedMessage, ProviderPermissionDecision } from '@/shared/index.js';
import { getAntigravityConversationDbPath, parseAntigravityModelVariant, readObjectRecord } from '@/shared/index.js';

type PermissionOutcome = 'allow_once' | 'reject_once' | 'timeout';

type PendingPermission = {
  requestId: string;
  sessionId: string;
  toolName: string;
  input: unknown;
  context: { onceOnly: true };
  receivedAt: Date;
  answer(decision: ProviderPermissionDecision): void;
};

type AcpTurnOptions = {
  cwd: string;
  appSessionId: string;
  providerSessionId: string | null;
  model: string | undefined;
  effort: string | undefined;
  /** Native ACP mode id (`default`, `accept-edits`, `auto`, `plan`) applied before the prompt. */
  mode: string;
  /** Servers the CLI does not start by itself in an ACP session, in the shape `session/new` takes. */
  mcpServers: AnyRecord[];
  prompt: string;
  send(message: AnyRecord): void;
  end(): void;
  onEvent(event: AnyRecord): void;
  onPermission(event: AnyRecord & { kind: NormalizedMessage['kind'] }): void;
  /** The CLI does not offer Auto here, so this turn asks for approval as in `default`. */
  onAutoUnavailable(): void;
  onFailure(error: Error): void;
  permissions: AntigravityAcpPermissions;
};

const SETUP_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 3_000;
const APPROVAL_TIMEOUT_MS = 120_000;
/** The CLI's step type of a model response, which also names the tool calls it makes. */
const MODEL_RESPONSE_STEP_TYPE = 15;

/**
 * Finds the transcript step a tool call became. ACP names a call only by the
 * model's own id, while the saved conversation numbers it as a step; the CLI's
 * database has both, and stores the step before it announces the call.
 */
function readToolStepIndex(conversationId: string, toolCallId: string): number | null {
  try {
    const db = new Database(getAntigravityConversationDbPath(conversationId), { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare(`
        SELECT idx FROM steps
        WHERE step_type <> ? AND instr(step_payload, CAST(? AS BLOB)) > 0
        ORDER BY idx DESC LIMIT 1
      `).get(MODEL_RESPONSE_STEP_TYPE, toolCallId) as { idx?: unknown } | undefined;
      return Number.isSafeInteger(row?.idx) ? row!.idx as number : null;
    } finally {
      db.close();
    }
  } catch {
    // Another CLI version may store its steps differently.
    return null;
  }
}

/** Reads the transcript step out of a message id such as `step-3`; any other id still tells messages apart. */
function readMessageStep(messageId: unknown): unknown {
  const step = typeof messageId === 'string' ? /^step-(\d+)$/.exec(messageId) : null;
  return step ? Number(step[1]) : messageId;
}

/** The runtime may use protected stream-json if ACP is unavailable before submission. */
export class AntigravityAcpUnavailable extends Error {}

/** Tracks live approvals for the Antigravity runtime's chat permission gateway. */
export class AntigravityAcpPermissions {
  private readonly pending = new Map<string, PendingPermission>();

  add(request: PendingPermission): void {
    this.pending.set(request.requestId, request);
  }

  remove(requestId: string): void {
    this.pending.delete(requestId);
  }

  resolve(requestId: string, decision: ProviderPermissionDecision): void {
    this.pending.get(requestId)?.answer(decision);
  }

  listPending(sessionId: string): unknown[] {
    return [...this.pending.values()]
      .filter((request) => request.sessionId === sessionId)
      .map(({ answer: _answer, ...request }) => request);
  }
}

/** Holds the ACP connection for one Antigravity runtime turn. */
export class AntigravityAcpTurn {
  private nextId = 0;
  private readonly requests = new Map<number, { resolve(result: AnyRecord): void; reject(error: Error): void }>();
  private readonly permissions = new Map<string | number, (outcome?: PermissionOutcome) => void>();
  private readonly tools = new Map<string, { step?: number | string; name?: string; input?: unknown }>();
  private sessionId: string | null = null;
  private acceptsUpdates = false;
  private promptSubmitted = false;
  private stopped = false;
  private setupTimer: ReturnType<typeof setTimeout> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: AcpTurnOptions) {}

  private send(fields: AnyRecord): void {
    this.options.send({ jsonrpc: '2.0', ...fields });
  }

  private request(method: string, params: AnyRecord): Promise<AnyRecord> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private rejectRequest(id: string | number): void {
    this.send({ id, error: { code: -32601, message: 'Unsupported ACP client request' } });
  }

  receive(message: AnyRecord): void {
    if (message.jsonrpc !== '2.0') throw new AntigravityAcpUnavailable('Antigravity did not speak ACP over stdio.');
    const id = message.id;
    const params = readObjectRecord(message.params);
    if (typeof message.method === 'string') {
      if (message.method === 'session/update' && this.acceptsUpdates && params?.sessionId === this.sessionId) {
        this.handleUpdate(readObjectRecord(params?.update));
      } else if (message.method === '$/cancel_request' && params) {
        this.permissions.get(params.requestId)?.();
      } else if (typeof id === 'number' || typeof id === 'string') {
        if (message.method === 'session/request_permission') {
          this.askPermission(id, params);
        } else {
          this.rejectRequest(id);
        }
      }
      return;
    }
    if (typeof id !== 'number') return;
    const request = this.requests.get(id);
    if (!request) return;
    this.requests.delete(id);
    const error = readObjectRecord(message.error);
    if (error) {
      const detail = typeof error.message === 'string' ? error.message : 'Antigravity ACP request failed.';
      request.reject(error.code === -32601 ? new AntigravityAcpUnavailable(detail) : new Error(detail));
    } else {
      request.resolve(readObjectRecord(message.result) ?? {});
    }
  }

  private askPermission(id: string | number, params: AnyRecord | null): void {
    if (this.permissions.has(id)) return;
    const tool = readObjectRecord(params?.toolCall);
    const options = Array.isArray(params?.options) ? params.options.map(readObjectRecord) : [];
    const choice = (kind: string) => {
      const matches = options.filter((option) => option?.kind === kind);
      const optionId = matches.length === 1 ? matches[0]?.optionId : null;
      return typeof optionId === 'string' && optionId
        && options.filter((option) => option?.optionId === optionId).length === 1 ? optionId : null;
    };
    const allowOnce = choice('allow_once');
    const rejectOnce = choice('reject_once');
    const reply = (optionId: string | null) => this.send({ id, result: { outcome: optionId
      ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
    if (!this.acceptsUpdates || params?.sessionId !== this.sessionId || !tool || !allowOnce) {
      reply(null);
      return;
    }

    const requestId = `antigravity-${randomUUID()}`;
    const toolName = typeof tool.name === 'string' ? tool.name : 'Antigravity Tool';
    const input = tool.rawInput ?? tool.args ?? { title: tool.title };
    const context = { onceOnly: true } as const;
    const settle = (outcome?: PermissionOutcome) => {
      clearTimeout(timer);
      this.permissions.delete(id);
      this.options.permissions.remove(requestId);
      const decided = outcome === 'allow_once' || outcome === 'reject_once';
      this.options.onPermission({ kind: decided ? 'permission_resolved' : 'permission_cancelled', requestId });
      if (outcome === 'reject_once') {
        this.options.onPermission({ kind: 'error', content: 'Antigravity tool approval was denied.' });
      } else if (outcome === 'timeout') {
        this.options.onPermission({ kind: 'error', content: 'Antigravity tool approval timed out.' });
      }
      if (outcome === 'allow_once') reply(allowOnce);
      else reply(outcome === 'reject_once' ? rejectOnce : null);
    };
    const timer = setTimeout(() => settle('timeout'), APPROVAL_TIMEOUT_MS);
    timer.unref();
    this.permissions.set(id, settle);
    this.options.permissions.add({
      requestId, sessionId: this.options.appSessionId, toolName, input, context, receivedAt: new Date(),
      answer: (decision) => settle(decision.allow === true ? 'allow_once' : 'reject_once'),
    });
    this.options.onPermission({ kind: 'permission_request', requestId, toolName, input, context });
  }

  private handleUpdate(update: AnyRecord | null): void {
    if (!update) return;
    const content = readObjectRecord(update.content);
    if (update.sessionUpdate === 'agent_message_chunk' && content?.type === 'text') {
      this.options.onEvent({ event: 'step_update', step_update: {
        step_type: 'agent_response', step_index: readMessageStep(update.messageId), text_delta: content.text,
      } });
    } else if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && typeof update.toolCallId === 'string') {
      const tool = this.tools.get(update.toolCallId) ?? {};
      if (typeof update.name === 'string' && update.name) tool.name = update.name;
      const input = update.rawInput ?? update.args;
      if (input !== undefined) tool.input = input;
      this.tools.set(update.toolCallId, tool);
      const completed = update.status === 'completed' || update.status === 'failed';
      // ACP can announce a tool before its arguments arrive. Let the common
      // tool renderer see the arguments before it deduplicates the first row.
      if (!completed && (!tool.name || tool.input === undefined)) return;
      // Without a step the call keeps an id of its own, which no saved row has.
      tool.step ??= readToolStepIndex(String(this.sessionId), update.toolCallId) ?? update.toolCallId;
      const output = readObjectRecord(update.rawOutput)?.output ?? update.rawOutput;
      this.options.onEvent({ event: 'step_update', step_update: {
        step_type: 'tool', step_index: tool.step, state: completed ? 'DONE' : 'ACTIVE',
        tool_info: {
          name: tool.name ?? update.title, parameters: tool.input,
          output: typeof output === 'string' ? output : JSON.stringify(output),
          error: update.status === 'failed' ? {} : undefined,
        },
      } });
    }
  }

  get submitted(): boolean {
    return this.promptSubmitted;
  }

  /** Applies the chosen model, level and mode; returns the mode the session really runs in. */
  private async configure(session: AnyRecord): Promise<string> {
    const configOptions = (result: AnyRecord) => Array.isArray(result.configOptions)
      ? result.configOptions.map(readObjectRecord) : [];
    const choices = (option: AnyRecord | null | undefined): unknown[] => {
      if (!Array.isArray(option?.options)) return [];
      return option.options.flatMap((item: unknown) => {
        const group = readObjectRecord(item);
        if (!Array.isArray(group?.options)) return [group?.value];
        return group.options.map((value: unknown) => readObjectRecord(value)?.value);
      });
    };
    const select = async (option: AnyRecord | null | undefined, value: string | undefined, force = false) => {
      if (value === undefined || this.stopped || (!force && value === option?.currentValue)) return [];
      if (typeof option?.id !== 'string' || !choices(option).includes(value)) {
        throw new AntigravityAcpUnavailable('Antigravity ACP cannot apply the requested session configuration.');
      }
      const selected = await this.request('session/set_config_option', { sessionId: this.sessionId, configId: option.id, value });
      return configOptions(selected);
    };

    // ACP uses family model IDs and a separate thought-level selector. Keep the
    // same native model/effort selection requested by the stream-json runner.
    const config = configOptions(session);
    const modelConfig = config.find((option) => option?.category === 'model');
    const model = this.options.model;
    const variant = model && !choices(modelConfig).includes(model) ? parseAntigravityModelVariant(model) : null;
    const selectedModel = variant?.family ?? model;
    const updatedConfig = await select(modelConfig, selectedModel);
    const effortConfig = (updatedConfig.length ? updatedConfig : config).find((option) => option?.id === 'thought_level');
    // Selecting a model can reset thinking even if the previous level matched.
    await select(effortConfig, this.options.effort ?? variant?.level, Boolean(selectedModel && selectedModel !== modelConfig?.currentValue));
    const modes = readObjectRecord(session.modes);
    const available = Array.isArray(modes?.availableModes)
      ? modes.availableModes.map((mode: unknown) => readObjectRecord(mode)?.id) : null;
    let mode = this.options.mode;
    if (available && !available.includes(mode)) {
      // Auto depends on the machine and the account: the CLI offers it only with
      // its sandbox. A stream-json run would then deny whatever needs approval,
      // so the turn stays here, where it can ask. An older CLI may lack another
      // mode; that one falls back to stream-json instead of running in the wrong one.
      if (mode !== 'auto' || !available.includes('default')) {
        throw new AntigravityAcpUnavailable(`This Antigravity CLI has no ACP mode "${mode}".`);
      }
      mode = 'default';
    }
    if (!this.stopped) await this.request('session/set_mode', { sessionId: this.sessionId, modeId: mode });
    return mode;
  }

  start(): void {
    this.setupTimer = setTimeout(() => {
      this.options.onFailure(new Error('Antigravity ACP session setup timed out.'));
    }, SETUP_TIMEOUT_MS);
    this.setupTimer.unref();
    void this.run().catch((error: unknown) => {
      if (!this.stopped) this.options.onFailure(error instanceof Error ? error : new Error(String(error)));
    });
  }

  private async run(): Promise<void> {
    const init = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (this.stopped) return;
    if (init.protocolVersion !== 1) throw new AntigravityAcpUnavailable('Antigravity ACP protocol version 1 is required.');
    const capabilities = readObjectRecord(init.agentCapabilities);
    const sessionCapabilities = readObjectRecord(capabilities?.sessionCapabilities);
    const providerSessionId = this.options.providerSessionId;
    if (providerSessionId && !sessionCapabilities?.resume) {
      throw new AntigravityAcpUnavailable('This Antigravity CLI cannot resume existing conversations over ACP.');
    }
    const params = { cwd: this.options.cwd, mcpServers: this.options.mcpServers };
    const session = providerSessionId
      ? await this.request('session/resume', { ...params, sessionId: providerSessionId })
      : await this.request('session/new', params);
    if (this.stopped) return;
    const sessionId = providerSessionId ?? session.sessionId;
    if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_.:-]+$/.test(sessionId)
      || (session.sessionId !== undefined && session.sessionId !== sessionId)) {
      throw new Error('Antigravity ACP reported an inconsistent conversation id.');
    }
    this.sessionId = sessionId;
    const mode = await this.configure(session);
    if (this.stopped) return;
    clearTimeout(this.setupTimer);
    this.options.onEvent({ event: 'init', conversation_id: sessionId });
    if (mode !== this.options.mode) this.options.onAutoUnavailable();
    this.acceptsUpdates = true;
    this.promptSubmitted = true;
    const result = await this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: this.options.prompt }] });
    if (this.stopped) return;
    this.acceptsUpdates = false;
    this.clearPermissions();
    const usage = readObjectRecord(result.usage);
    if (result.stopReason !== 'end_turn' && result.stopReason !== 'max_tokens') {
      throw new Error(`Antigravity ACP stopped the turn: ${String(result.stopReason)}.`);
    }
    this.options.onEvent({ event: 'result', result: { conversation_id: sessionId, status: 'SUCCESS', usage: usage ? {
      input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, total_tokens: usage.totalTokens,
      cache_read_tokens: usage.cachedReadTokens, thinking_tokens: usage.thoughtTokens,
    } : undefined } });
    await this.close(sessionCapabilities);
  }

  private async close(capabilities: AnyRecord | null): Promise<void> {
    if (capabilities?.close) {
      this.closeTimer = setTimeout(() => this.options.end(), CLOSE_TIMEOUT_MS);
      this.closeTimer.unref();
      try { await this.request('session/close', { sessionId: this.sessionId }); }
      catch { /* EOF still lets the ACP process finish shutting down. */ }
    }
    if (!this.stopped) this.options.end();
  }

  private clearPermissions(): void {
    for (const settle of this.permissions.values()) settle();
  }

  cancel(): void {
    this.stopped = true;
    this.acceptsUpdates = false;
    if (this.sessionId) this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
    this.clearPermissions();
  }

  finish(): void {
    this.stopped = true;
    this.acceptsUpdates = false;
    clearTimeout(this.setupTimer);
    clearTimeout(this.closeTimer);
    for (const request of this.requests.values()) request.reject(new Error('Antigravity ACP connection closed.'));
    this.requests.clear();
    this.clearPermissions();
  }
}
