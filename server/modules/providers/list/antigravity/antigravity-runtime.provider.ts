import crossSpawn from 'cross-spawn';

import { notifyApprovalRequired, notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import {
  AntigravityAcpPermissions,
  AntigravityAcpTurn,
  AntigravityAcpUnavailable,
} from '@/modules/providers/list/antigravity/antigravity-acp.provider.js';
import { resolveAntigravityExecutable } from '@/modules/providers/list/antigravity/antigravity-cli.js';
import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import { AntigravityMcpProvider } from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';
import {
  ANTIGRAVITY_PREDEFINED_MODELS,
  resolveAntigravityModelArgs,
} from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { antigravityRunBindings } from '@/modules/providers/services/antigravity-run-bindings.service.js';
import type {
  AnyRecord,
  IProviderRuntime,
  NormalizedMessage,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
} from '@/shared/index.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
  createCompleteMessage,
  createNormalizedMessage,
  errorMessage,
  getAntigravityTranscriptPath,
  normalizeAntigravityTokenUsage,
  normalizeAntigravityToolCall,
  readObjectRecord,
  readOptionalString,
  SIDE_CONVERSATION_BOUNDARY_PROMPT,
  SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
  SIDE_QUESTION_ANSWER_SEPARATOR,
} from '@/shared/index.js';

type AntigravityProcess = ReturnType<typeof crossSpawn> & {
  aborted?: boolean;
  cancelAcp?: () => void;
  exited?: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  acpExitTimer?: ReturnType<typeof setTimeout>;
};

type AntigravitySpawn = (
  command: string, args: string[],
  options: { cwd: string; stdio: ['pipe', 'pipe', 'pipe'] },
) => AntigravityProcess;

type AntigravityRuntimeDependencies = {
  spawnProcess: AntigravitySpawn;
  abortTimeoutMs: number;
  drainTimeoutMs: number;
  sideQuestionTimeoutMs: number;
  forkProvider: Pick<AntigravityForkProvider, 'forkSideQuestion'>;
  mcpProvider: Pick<AntigravityMcpProvider, 'listAcpProjectServers'>;
};

/** Publishes the id reported by this subprocess, never a guess from shared disk state. */
function announceAntigravityConversation(writer: ProviderRuntimeWriter, conversationId: string): void {
  writer.setSessionId?.(conversationId);
  writer.send(createNormalizedMessage({
    kind: 'session_created',
    newSessionId: conversationId,
    sessionId: conversationId,
    provider: 'antigravity',
  }));
}

const AGY_CONTROL_MARKERS = ['<WAITING_FOR_EVENTS>', '</WAITING_FOR_EVENTS>'] as const;
const STDERR_BUFFER_LIMIT = 64 * 1024;
const STREAM_LINE_LIMIT = 4 * 1024 * 1024;
const AUTO_UNAVAILABLE_MESSAGE = 'Auto isn\'t available here because the Antigravity CLI doesn\'t offer it. This chat asks for approval instead.';
const NOT_INSTALLED_MESSAGE = 'Antigravity CLI is not installed. Install it from https://antigravity.google/cli/install.sh';

/**
 * Turns the reply text of one turn into chat messages, without the CLI's
 * control tags. The CLI does not mark where a message ends, so the runtime
 * calls `finishMessage` where something else follows: a tool call, the next
 * response step or the end of the turn.
 *
 * Every message is sent whole when it is finished; that is what the Agent API
 * reads. With `streamsText` its pieces are sent as they arrive as well, and the
 * whole message then takes their place.
 */
function createReplyWriter(
  streamsText: boolean,
  sendDelta: (text: string, startsMessage: boolean) => void,
  sendMessage: (text: string, replacesDeltas: boolean) => void,
) {
  let text = '';
  // The start of what may become a control tag, until the next chunk tells.
  let heldText = '';
  let hasSentDeltas = false;
  let hasReplied = false;

  const append = (visibleText: string) => {
    text += visibleText;
    if (!streamsText || !visibleText || !text.trim()) return;
    sendDelta(hasSentDeltas ? visibleText : text, !hasSentDeltas);
    hasSentDeltas = true;
  };

  return {
    write(chunk: string) {
      let received = heldText + chunk;
      for (const marker of AGY_CONTROL_MARKERS) received = received.replaceAll(marker, '');
      let heldLength = 0;
      for (const marker of AGY_CONTROL_MARKERS) {
        for (let length = 1; length < marker.length; length += 1) {
          if (received.endsWith(marker.slice(0, length))) heldLength = Math.max(heldLength, length);
        }
      }
      heldText = received.slice(received.length - heldLength);
      append(received.slice(0, received.length - heldLength));
    },
    finishMessage() {
      append(heldText);
      if (text.trim()) {
        sendMessage(text.trim(), hasSentDeltas);
        hasReplied = true;
      }
      text = '';
      heldText = '';
      hasSentDeltas = false;
    },
    hasReplied: () => hasReplied,
  };
}

/**
 * The CLI's counterpart of each permission mode: the ACP mode of a chat, which
 * can show an approval request, and the flags of a run that cannot. Bypass has
 * nothing to ask, so it never needs ACP. `default` is spelled out because the
 * CLI's own default may approve edits; `agentMode: ''` is its review mode
 * (https://antigravity.google/docs/cli/modes).
 */
const PERMISSION_MODES: Record<string, { acpMode: string | null; args: string[] }> = {
  default: {
    acpMode: 'default',
    args: [
      '--settings', JSON.stringify({ agentMode: '', toolPermission: 'request-review' }),
      '--dangerously-skip-permissions=false',
    ],
  },
  auto: { acpMode: 'auto', args: ['--mode', 'auto', '--dangerously-skip-permissions=false'] },
  acceptEdits: { acpMode: 'accept-edits', args: ['--mode', 'accept-edits'] },
  plan: { acpMode: 'plan', args: ['--mode', 'plan'] },
  bypassPermissions: { acpMode: null, args: ['--dangerously-skip-permissions'] },
};

/** Stops the process, retaining ownership until exit and escalating uncooperative children. */
function terminateAntigravityProcess(child: AntigravityProcess, timeoutMs: number): void {
  if (child.exited || child.killTimer) return;
  child.killTimer = setTimeout(() => {
    if (!child.exited) child.kill('SIGKILL');
  }, timeoutMs);
  child.killTimer.unref();
  child.kill('SIGTERM');
}

/** Surfaces policy denials even when the headless turn otherwise succeeded. */
function reportDeniedActions(actions: unknown, writer: ProviderRuntimeWriter, sessionId: string): void {
  if (!Array.isArray(actions) || actions.length === 0) return;
  const names = new Set<string>();
  for (const item of actions) {
    const action = readObjectRecord(item);
    const name = readOptionalString(action?.display_name) ?? readOptionalString(action?.action);
    if (name) names.add(name.replace(/[\r\n]/g, ' ').slice(0, 100));
    if (names.size >= 10) break;
  }
  const blocked = names.size ? `Antigravity blocked these actions: ${[...names].join(', ')}.` : 'Antigravity blocked one or more actions.';
  writer.send(createNormalizedMessage({
    kind: 'error', provider: 'antigravity', sessionId,
    content: `${blocked} Headless runs automatically deny actions that require approval. Review the Antigravity permission rules, or run the chat in any mode except Bypass with an ACP-capable Antigravity CLI to approve individual actions.`,
  }));
}

/** Runs one Antigravity prompt, with ACP approvals when the chat can receive them. */
async function runAntigravity(
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
  providerSessionId: string | null,
  dependencies: AntigravityRuntimeDependencies,
  activeProcesses: Map<string, AntigravityProcess>,
  permissions: AntigravityAcpPermissions | null,
  /** Chats that were told once that Auto is not available. */
  chatsToldAutoIsUnavailable: Set<string>,
  startup: { aborted: boolean },
  releasePendingBinding: () => void,
  sideQuestion?: { signal: AbortSignal; agentName: string; projectPath: string },
): Promise<void> {
  const appSessionId = readOptionalString(options.sessionId);
  const fallbackSessionId = appSessionId ?? providerSessionId ?? `${Date.now()}`;
  const processKey = appSessionId ?? providerSessionId ?? fallbackSessionId;
  const workingDirectory = readOptionalString(options.cwd)
    ?? readOptionalString(options.projectPath) ?? process.cwd();
  const sessionSummary = readOptionalString(options.sessionSummary) ?? null;
  let nativeSessionId = providerSessionId;
  if (providerSessionId) writer.setSessionId?.(providerSessionId);

  let terminalNotificationSent = false;
  const notifyTerminalState = (outcome: { code?: number | null; error?: Error; aborted?: boolean }) => {
    if (sideQuestion) return;
    if (terminalNotificationSent) return;
    terminalNotificationSent = true;
    try {
      if (outcome.aborted || (outcome.code === 0 && !outcome.error)) {
        notifyRunStopped({
          userId: writer.userId ?? null, provider: 'antigravity', sessionId: fallbackSessionId,
          sessionName: sessionSummary, stopReason: outcome.aborted ? 'aborted' : 'completed',
        });
      } else {
        notifyRunFailed({
          userId: writer.userId ?? null, provider: 'antigravity', sessionId: fallbackSessionId,
          sessionName: sessionSummary,
          error: outcome.error ? new Error(outcome.error.message.slice(-STDERR_BUFFER_LIMIT)) : `Antigravity CLI exited with code ${outcome.code ?? 'unknown'}`,
        });
      }
    } catch (error) {
      console.error('[Antigravity] Terminal notification failed:', error);
    }
  };
  const notifyApproval = (requestId: string, toolName: string) => {
    try {
      notifyApprovalRequired({
        userId: writer.userId ?? null, provider: 'antigravity', sessionId: fallbackSessionId,
        requestId, toolName, sessionName: sessionSummary,
      });
    } catch (error) {
      // The approval itself is already in the chat and must keep working.
      console.error('[Antigravity] Approval notification failed:', error);
    }
  };
  const reportError = (error: Error) => {
    writer.send(createNormalizedMessage({
      kind: 'error', content: error.message.slice(-STDERR_BUFFER_LIMIT),
      sessionId: nativeSessionId ?? fallbackSessionId, provider: 'antigravity',
    }));
    writer.send(createCompleteMessage({
      provider: 'antigravity', sessionId: nativeSessionId ?? fallbackSessionId, exitCode: 1,
    }));
    notifyTerminalState({ error });
  };

  let resolvedModel: string | undefined;
  try {
    resolvedModel = await context.resolveResumeModel(appSessionId, readOptionalString(options.model));
    // "Default" is not a model id: the CLI picks its own model when it is given none.
    if (resolvedModel === ANTIGRAVITY_PREDEFINED_MODELS.DEFAULT) resolvedModel = undefined;
  } catch (error) {
    if (startup.aborted || sideQuestion?.signal.aborted) return;
    const resolvedError = error instanceof Error ? error : new Error(String(error));
    reportError(resolvedError);
    throw resolvedError;
  }
  if (startup.aborted || sideQuestion?.signal.aborted) return;

  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  const permissionMode = PERMISSION_MODES[String(options.permissionMode)] ?? PERMISSION_MODES.default;
  if (providerSessionId) args.push('--conversation', providerSessionId);
  const effort = readOptionalString(options.effort);
  let modelArgs: string[];
  try {
    modelArgs = effort && effort !== 'default'
      ? resolveAntigravityModelArgs(await context.getProviderModels(), resolvedModel, effort)
      : resolvedModel ? ['--model', resolvedModel] : [];
    args.push(...modelArgs);
  } catch (error) {
    if (startup.aborted || sideQuestion?.signal.aborted) return;
    const resolvedError = error instanceof Error ? error : new Error(String(error));
    reportError(resolvedError);
    throw resolvedError;
  }
  if (startup.aborted || sideQuestion?.signal.aborted) return;
  if (sideQuestion) {
    // Native permission rules override global/project auto-approval. Plan mode
    // alone does not prevent shell/MCP side effects. Never inherit bypass mode.
    // https://antigravity.google/docs/permissions?tab=cli
    args.push('--agent', sideQuestion.agentName, '--add-dir', sideQuestion.projectPath,
      '--mode', 'plan', '--disable-slash-commands', '--settings', JSON.stringify({
        toolPermission: 'request-review',
        permissions: {
          allow: [`read_file(${sideQuestion.projectPath.replace(/\\/g, '/')})`], ask: [],
          deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'],
        },
      }));
  } else {
    args.push(...permissionMode.args);
  }

  const prompt = appendFilesInputTag(appendImagesInputTag(command, options.images), options.files);
  const interactive = Boolean(permissions && appSessionId && writer.isWebSocketWriter && permissionMode.acpMode);
  const mcpServers = interactive ? await dependencies.mcpProvider.listAcpProjectServers(workingDirectory) : [];
  if (startup.aborted) return;
  const runAttempt = (overAcp: boolean): Promise<void> => new Promise((resolve, reject) => {
    let child: AntigravityProcess;
    try {
      child = dependencies.spawnProcess(
        resolveAntigravityExecutable(),
        overAcp ? ['acp', '--dangerously-skip-permissions=false'] : args,
        { cwd: workingDirectory, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch (error) {
      const resolvedError = error instanceof Error ? error : new Error(String(error));
      reportError(resolvedError);
      reject(resolvedError);
      return;
    }
    activeProcesses.set(processKey, child);
    const abortSideQuestion = () => {
      child.aborted = true;
      terminateAntigravityProcess(child, dependencies.abortTimeoutMs);
    };
    sideQuestion?.signal.addEventListener('abort', abortSideQuestion, { once: true });
    if (sideQuestion?.signal.aborted) abortSideQuestion();
    let acp: AntigravityAcpTurn | undefined;
    let stderrBuffer = '';
    let stdoutBuffer = '';
    let settled = false;
    let failure: Error | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let closing = false;
    const sideDeadline = sideQuestion ? setTimeout(() => {
      failure = new Error('Antigravity side question timed out.');
      terminateAntigravityProcess(child, dependencies.abortTimeoutMs);
    }, dependencies.sideQuestionTimeoutMs) : undefined;
    sideDeadline?.unref();
    let sawResult = false;
    let deniedActions: unknown;
    let sawInit = false;
    const toolSteps = new Set<unknown>();
    const completedToolSteps = new Set<unknown>();
    let responseStep: unknown;
    const repliedSteps = new Set<unknown>();
    /** The id the session history gives the row of a step, so the saved row takes the live one's place. */
    const stepRowId = (step: unknown) => `${appSessionId ?? nativeSessionId ?? fallbackSessionId}-${step}`;
    const send = (fields: AnyRecord & { kind: NormalizedMessage['kind'] }) => writer.send(createNormalizedMessage({
      ...fields, provider: 'antigravity', sessionId: nativeSessionId ?? fallbackSessionId,
    }));
    const reply = createReplyWriter(
      options.streamsText === true,
      (text, startsMessage) => {
        for (const message of context.normalizeMessage(text, nativeSessionId ?? fallbackSessionId)) {
          writer.send(startsMessage ? { ...message, startsStreamedText: true } : message);
        }
      },
      (text, replacesDeltas) => {
        const isStepRow = Number.isSafeInteger(responseStep) && !repliedSteps.has(responseStep);
        repliedSteps.add(responseStep);
        send({
          ...(isStepRow && { id: stepRowId(responseStep) }),
          kind: 'text', role: 'assistant', content: text, ...(replacesDeltas && { replacesStreamedText: true }),
        });
      },
    );
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    const releaseProcess = () => {
      child.exited = true;
      clearTimeout(child.killTimer);
      clearTimeout(child.acpExitTimer);
      // A delayed exit from an aborted run must not erase its replacement.
      if (activeProcesses.get(processKey) === child) activeProcesses.delete(processKey);
    };
    child.once('exit', (code) => {
      clearTimeout(sideDeadline);
      child.exited = true;
      clearTimeout(child.killTimer);
      clearTimeout(child.acpExitTimer);
      // Descendants may inherit the pipes. Retain late-output suppression and
      // ownership while allowing a bounded drain after the native owner exits.
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.stdin?.destroy();
        finishProcess(code);
      }, dependencies.drainTimeoutMs);
    });

    const readEvent = (event: AnyRecord | null) => {
      if (child.aborted || failure || closing) return;
      const step = readObjectRecord(event?.step_update);
      const result = readObjectRecord(event?.result);
      const id = readOptionalString(event?.conversation_id)
        ?? readOptionalString(step?.conversation_id)
        ?? readOptionalString(result?.conversation_id);
      if (event?.event === 'init') {
        if (!readOptionalString(event.conversation_id)) throw new Error('Antigravity init event is missing its conversation id');
        sawInit = true;
      }
      const terminalError = event?.event === 'result' && result?.status !== 'SUCCESS';
      if (id && !terminalError) {
        if (!/^[a-zA-Z0-9_.:-]+$/.test(id) || (nativeSessionId && nativeSessionId !== id)) {
          throw new Error('Antigravity CLI reported an inconsistent conversation id');
        }
        if (!nativeSessionId) {
          if (event?.event !== 'init') throw new Error('Antigravity CLI reported a conversation before init');
          nativeSessionId = id;
          announceAntigravityConversation(writer, id);
          releasePendingBinding();
        }
      }
      if (event?.event === 'step_update' && step?.step_type === 'agent_response'
        && typeof step.text_delta === 'string') {
        if (step.step_index !== responseStep) reply.finishMessage();
        responseStep = step.step_index;
        reply.write(step.text_delta);
      }
      if (event?.event === 'step_update' && step?.step_type === 'tool'
        && (Number.isSafeInteger(step.step_index) || typeof step.step_index === 'string')) {
        const index = step.step_index;
        const tool = readObjectRecord(step.tool_info);
        const resultId = stepRowId(index);
        const toolId = `${resultId}-call`;
        if (tool && !toolSteps.has(index)) {
          toolSteps.add(index);
          reply.finishMessage();
          const toolName = readOptionalString(tool.name) ?? readOptionalString(step.tool_name) ?? 'Antigravity Tool';
          send({ id: toolId, kind: 'tool_use', toolId, ...normalizeAntigravityToolCall(toolName, tool.parameters, 'live') });
        }
        if (tool && step.state === 'DONE' && !completedToolSteps.has(index)) {
          completedToolSteps.add(index);
          reply.finishMessage();
          const error = readObjectRecord(tool.error);
          send({
            id: resultId, kind: 'tool_result', toolId,
            content: typeof tool.output === 'string' ? tool.output : readOptionalString(error?.message) ?? '',
            isError: Boolean(error),
          });
        }
      }
      const usage = result?.usage ?? step?.usage;
      if (usage) send({ kind: 'status', text: 'token_budget', tokenBudget: normalizeAntigravityTokenUsage(usage) });
      if (event?.event === 'result' && result) {
        sawResult = true;
        deniedActions = result.denied_actions ?? event.denied_actions;
        if (result.status !== 'SUCCESS') {
          failure = new Error(readOptionalString(result.error) ?? `Antigravity CLI returned ${String(result.status)}`);
        } else if (typeof result.response === 'string') {
          reply.finishMessage();
          if (!reply.hasReplied()) reply.write(result.response);
        }
      }
    };
    const readLine = (line: string) => {
      if (!line.trim() || child.aborted || failure || closing) return;
      const event = readObjectRecord(JSON.parse(line));
      if (acp && event) acp.receive(event);
      else readEvent(event);
    };
    const readStdout = (chunk: string, finish = false) => {
      stdoutBuffer += chunk;
      let newline: number;
      while ((newline = stdoutBuffer.indexOf('\n')) !== -1) {
        if (newline > STREAM_LINE_LIMIT) throw new Error('Antigravity CLI output record exceeds the size limit');
        const line = stdoutBuffer.slice(0, newline);
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        readLine(line);
      }
      if (stdoutBuffer.length > STREAM_LINE_LIMIT) throw new Error('Antigravity CLI output record exceeds the size limit');
      if (finish && stdoutBuffer) { readLine(stdoutBuffer); stdoutBuffer = ''; }
    };
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (data: string) => {
      try { readStdout(data); }
      catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        stdoutBuffer = '';
        terminateAntigravityProcess(child, dependencies.abortTimeoutMs);
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (data: string) => {
      stderrBuffer = (stderrBuffer + data).slice(-STDERR_BUFFER_LIMIT);
    });
    child.once('error', (error) => {
      failure = (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? new Error(NOT_INSTALLED_MESSAGE)
        : error;
      // Node follows spawn errors with close. Retain the process until then.
    });
    const finishProcess = (code: number | null) => {
      if (closing) return;
      clearTimeout(drainTimer);
      clearTimeout(sideDeadline);
      sideQuestion?.signal.removeEventListener('abort', abortSideQuestion);
      releaseProcess();
      if (child.aborted) {
        acp?.finish();
        closing = true;
        notifyTerminalState({ aborted: true });
        settle();
        return;
      }
      try { readStdout('', true); }
      catch (error) { failure = error instanceof Error ? error : new Error(String(error)); }
      reply.finishMessage();
      reportDeniedActions(deniedActions, writer, nativeSessionId ?? fallbackSessionId);
      closing = true;
      acp?.finish();
      void (async () => {
        if (acp && !acp.submitted && (failure instanceof AntigravityAcpUnavailable
          || (!failure && /(?:(?:unknown|unrecognized|unsupported) (?:command|subcommand)|unexpected (?:positional )?argument).*\bacp\b/i.test(stderrBuffer)))) {
          settle(new AntigravityAcpUnavailable('Antigravity ACP is unavailable.'));
          return;
        }
        // Even an ACP method error cannot authorize replay after prompt submission.
        if (failure instanceof AntigravityAcpUnavailable) failure = new Error(failure.message);
        if (!failure && code === 0 && (!nativeSessionId || !sawInit || !sawResult)) {
          failure = new Error(acp
            ? 'Antigravity ACP exited before returning a session and prompt result.'
            : 'Antigravity CLI did not report an init conversation id and result; a CLI with stream-json support is required');
        }
        if (!failure && code !== 0) {
          const installed = code === 127 || code === null ? await context.isProviderInstalled() : true;
          if (startup.aborted) {
            notifyTerminalState({ aborted: true });
            settle();
            return;
          }
          failure = new Error(!installed
            ? NOT_INSTALLED_MESSAGE
            : `Antigravity CLI exited with code ${code ?? 'unknown'}${stderrBuffer.trim() ? `: ${stderrBuffer.trim()}` : ''}`);
        }
        if (failure) {
          reportError(failure);
          settle(failure);
        } else {
          writer.send(createCompleteMessage({
            provider: 'antigravity', sessionId: nativeSessionId ?? fallbackSessionId, exitCode: 0,
          }));
          notifyTerminalState({ code: 0 });
          settle();
        }
      })().catch((error) => {
        if (startup.aborted) { notifyTerminalState({ aborted: true }); settle(); return; }
        const resolvedError = error instanceof Error ? error : new Error(String(error));
        reportError(resolvedError);
        settle(resolvedError);
      });
    };
    child.once('close', finishProcess);
    // JSON stdin preserves multiline/leading-dash prompts and keeps them out of argv.
    child.stdin?.on('error', (error) => {
      failure ??= error;
      terminateAntigravityProcess(child, dependencies.abortTimeoutMs);
    });
    if (overAcp && appSessionId && permissions) {
      // Use the same native selection if ACP later falls back to stream-json.
      const [, model, , effort] = modelArgs;
      const endAcpInput = () => {
        if (child.exited || child.acpExitTimer) return;
        child.acpExitTimer = setTimeout(
          () => terminateAntigravityProcess(child, dependencies.abortTimeoutMs),
          dependencies.abortTimeoutMs,
        );
        child.acpExitTimer.unref();
        child.stdin?.end();
      };
      acp = new AntigravityAcpTurn({
        cwd: workingDirectory, appSessionId, providerSessionId, model, effort, mode: permissionMode.acpMode ?? 'default',
        mcpServers, prompt, permissions, onEvent: readEvent,
        onAutoUnavailable: () => {
          if (chatsToldAutoIsUnavailable.has(appSessionId)) return;
          chatsToldAutoIsUnavailable.add(appSessionId);
          send({ kind: 'task_notification', summary: AUTO_UNAVAILABLE_MESSAGE, status: 'info' });
        },
        onPermission: (fields) => {
          send(fields);
          if (fields.kind === 'permission_request') notifyApproval(String(fields.requestId), String(fields.toolName));
        },
        onFailure: (error) => {
          failure ??= error;
          terminateAntigravityProcess(child, dependencies.abortTimeoutMs);
        },
        send: (message) => {
          if (!child.exited && child.stdin?.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
        },
        end: endAcpInput,
      });
      child.cancelAcp = () => {
        acp?.cancel();
        endAcpInput();
      };
      acp.start();
    } else {
      child.stdin?.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
    }
  });

  try {
    await runAttempt(interactive);
  } catch (error) {
    if (!interactive || !(error instanceof AntigravityAcpUnavailable)) throw error;
    if (!startup.aborted) await runAttempt(false);
  }
}

/** Providers registry and runtime tests consume this adapter with injectable subprocesses. */
export function createAntigravityRuntime(overrides: Partial<AntigravityRuntimeDependencies> = {}): IProviderRuntime {
  const dependencies = {
    spawnProcess: crossSpawn as AntigravitySpawn, abortTimeoutMs: 3000, drainTimeoutMs: 3000, sideQuestionTimeoutMs: 120_000,
    forkProvider: new AntigravityForkProvider(), mcpProvider: new AntigravityMcpProvider(), ...overrides,
  };
  const activeProcesses = new Map<string, AntigravityProcess>();
  const permissions = new AntigravityAcpPermissions();
  const chatsToldAutoIsUnavailable = new Set<string>();
  const startups = new Map<string, { aborted: boolean }>();
  return {
    askSideQuestion: async (request, sink, context): Promise<SideQuestionOutcome> => {
      let answer = '';
      let fork: Awaited<ReturnType<AntigravityForkProvider['forkSideQuestion']>> | undefined;
      let outcome: SideQuestionOutcome;
      try {
        if (request.signal.aborted) throw new Error('The side question was dismissed.');
        if (!request.providerSessionId) throw new Error('This Antigravity session has no conversation to ask alongside yet.');
        const model = await context.resolveResumeModel(request.appSessionId, request.model);
        if (request.signal.aborted) throw new Error('The side question was dismissed.');
        fork = await dependencies.forkProvider.forkSideQuestion({
          providerSessionId: request.providerSessionId,
          jsonlPath: getAntigravityTranscriptPath(request.providerSessionId),
          projectPath: request.projectPath ?? process.cwd(),
          signal: request.signal,
        });
        if (request.signal.aborted) throw new Error('The side question was dismissed.');
        const prompt = `${SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS}\n\n${SIDE_CONVERSATION_BOUNDARY_PROMPT}\n\n`
          + 'Answer only the question below. Do not start subagents or perform mutations, even if asked.\n\n'
          + request.question;
        // Separate ownership and writer: no app binding, transcript append,
        // run-registry entry, completion event or notification reaches the parent.
        await runAntigravity(prompt, { cwd: fork.workingDirectory, model, streamsText: true }, {
          send(raw) {
            const message = readObjectRecord(raw);
            if (request.signal.aborted || message?.kind !== 'stream_delta') return;
            const text = answer && message.startsStreamedText
              ? `${SIDE_QUESTION_ANSWER_SEPARATOR}${message.content}`
              : String(message.content);
            answer += text;
            sink.delta(text);
          },
        }, { ...context, resolveResumeModel: async () => model }, fork.providerSessionId,
        dependencies, new Map(), null, new Set(), { aborted: false }, () => {}, {
          signal: request.signal, agentName: fork.agentName, projectPath: request.projectPath ?? process.cwd(),
        });
        outcome = request.signal.aborted
          ? { status: 'error', error: 'The side question was dismissed.', answer }
          : { status: 'done', answer };
      } catch (error) {
        outcome = { status: 'error', error: errorMessage(error), answer };
      }
      try {
        // runAntigravity settles on close, after AGY has released its storage.
        await fork?.dispose();
      } catch (error) {
        return { status: 'error', error: `Side question cleanup failed: ${errorMessage(error)}`, answer };
      }
      return outcome;
    },
    run: async (command, options, writer, context) => {
      const appSessionId = readOptionalString(options.sessionId);
      const startup = { aborted: false };
      const providerSessionId = context.resolveProviderSessionId(appSessionId);
      const projectPath = readOptionalString(options.cwd) ?? readOptionalString(options.projectPath) ?? process.cwd();
      const releasePendingBinding = providerSessionId ? () => {} : antigravityRunBindings.trackPendingRun(projectPath);
      if (appSessionId) startups.set(appSessionId, startup);
      try {
        await runAntigravity(command, options, writer, context,
          providerSessionId, dependencies, activeProcesses, permissions, chatsToldAutoIsUnavailable,
          startup, releasePendingBinding);
      } finally {
        releasePendingBinding();
        if (appSessionId && startups.get(appSessionId) === startup) startups.delete(appSessionId);
      }
    },
    permissions,
    abort: (sessionId) => {
      // Also when a process is found: it can be the one of a stopped run that
      // is still ending, while the run to stop has not started its own yet.
      const startup = startups.get(sessionId);
      if (startup) startup.aborted = true;
      const child = activeProcesses.get(sessionId);
      if (child) {
        child.aborted = true;
        if (child.cancelAcp) child.cancelAcp();
        else terminateAntigravityProcess(child, dependencies.abortTimeoutMs);
      }
      return Boolean(child || startup);
    },
  };
}

/** Runtime adapter consumed by the Providers registry and runtime service. */
export const antigravityRuntime: IProviderRuntime = createAntigravityRuntime();
