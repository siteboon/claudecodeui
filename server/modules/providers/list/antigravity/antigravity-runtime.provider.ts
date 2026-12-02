import os from 'node:os';
import path from 'node:path';

import crossSpawn from 'cross-spawn';

import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { AntigravityForkProvider } from '@/modules/providers/list/antigravity/antigravity-fork.provider.js';
import { resolveAntigravityModelArgs } from '@/modules/providers/list/antigravity/antigravity-models.provider.js';
import { antigravityRunBindings } from '@/modules/providers/services/antigravity-run-bindings.service.js';
import type {
  AnyRecord,
  IProviderRuntime,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
} from '@/shared/index.js';
import {
  buildProviderCliEnv,
  appendFilesInputTag,
  appendImagesInputTag,
  createCompleteMessage,
  createNormalizedMessage,
  readObjectRecord,
  normalizeAntigravityTokenUsage,
  parseAntigravityModelVariant,
  normalizeAntigravityToolCall,
  resolveConfiguredCliExecutable,
  SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS,
  SIDE_CONVERSATION_BOUNDARY_PROMPT,
} from '@/shared/index.js';

import { AntigravityAcpPermissions, AntigravityAcpTurn, AntigravityAcpUnavailable } from './antigravity-acp.provider.js';

type AntigravityProcess = ReturnType<typeof crossSpawn> & {
  aborted?: boolean;
  cancelAcp?: () => void;
  exited?: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  acpExitTimer?: ReturnType<typeof setTimeout>;
};

type AntigravitySpawn = (
  command: string, args: string[],
  options: { cwd: string; stdio: ['pipe', 'pipe', 'pipe']; env: NodeJS.ProcessEnv },
) => AntigravityProcess;

type AntigravityRuntimeDependencies = {
  spawnProcess: AntigravitySpawn;
  abortTimeoutMs: number;
  drainTimeoutMs: number;
  sideQuestionTimeoutMs: number;
  forkProvider: Pick<AntigravityForkProvider, 'forkSideQuestion'>;
};

/** Reads a trimmed runtime option without accepting blank values. */
function readStringOption(options: AnyRecord, key: string): string | null {
  const value = options[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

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

/** Keeps split AGY control tags out of the text stream while forwarding ordinary text immediately. */
function createAntigravityStdoutFilter(sendVisibleText: (text: string) => void) {
  let pending = '';
  return {
    write(chunk: string) {
      pending += chunk;
      for (const marker of AGY_CONTROL_MARKERS) pending = pending.replaceAll(marker, '');
      let heldLength = 0;
      for (const marker of AGY_CONTROL_MARKERS) {
        for (let length = 1; length < marker.length; length += 1) {
          if (pending.endsWith(marker.slice(0, length))) heldLength = Math.max(heldLength, length);
        }
      }
      const visible = pending.slice(0, pending.length - heldLength);
      pending = pending.slice(visible.length);
      if (visible) sendVisibleText(visible);
    },
    finish() {
      if (pending) sendVisibleText(pending);
      pending = '';
    },
  };
}

const ACP_MODE_BY_PERMISSION_MODE: Record<string, string> = {
  default: 'default', acceptEdits: 'accept-edits', auto: 'auto', plan: 'plan',
};

/** Providers module runtime tests consume the native permission flag mapping. */
export function resolveAntigravityPermissionArgs(permissionMode: unknown): string[] {
  switch (permissionMode) {
    case 'plan': return ['--mode', 'plan'];
    case 'acceptEdits': return ['--mode', 'accept-edits'];
    case 'auto': return ['--mode', 'auto'];
    case 'bypassPermissions': return ['--dangerously-skip-permissions'];
    // Native auto mode can approve edits; explicitly select review mode.
    // https://antigravity.google/docs/cli/modes documents agentMode: ''.
    default: return ['--settings', JSON.stringify({ agentMode: '', toolPermission: 'request-review' })];
  }
}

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
    const name = action && (readStringOption(action, 'display_name') ?? readStringOption(action, 'action'));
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
  startup: { aborted: boolean },
  releasePendingBinding: () => void,
  sideQuestion?: { signal: AbortSignal; agentName: string; projectPath: string },
): Promise<void> {
  const appSessionId = readStringOption(options, 'sessionId');
  const fallbackSessionId = appSessionId ?? providerSessionId ?? `${Date.now()}`;
  const processKey = appSessionId ?? providerSessionId ?? fallbackSessionId;
  const workingDirectory = readStringOption(options, 'cwd')
    ?? readStringOption(options, 'projectPath') ?? process.cwd();
  const sessionSummary = readStringOption(options, 'sessionSummary');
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
    resolvedModel = await context.resolveResumeModel(appSessionId ?? undefined, readStringOption(options, 'model'));
  } catch (error) {
    if (startup.aborted || sideQuestion?.signal.aborted) return;
    const resolvedError = error instanceof Error ? error : new Error(String(error));
    reportError(resolvedError);
    throw resolvedError;
  }
  if (startup.aborted || sideQuestion?.signal.aborted) return;

  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  const permissionMode = options.permissionMode;
  const useDefaultPermissions = permissionMode !== 'plan' && permissionMode !== 'acceptEdits' && permissionMode !== 'bypassPermissions';
  // Every mode except bypass can stop to ask, so it runs over ACP when the chat can show the prompt.
  const acpMode = ACP_MODE_BY_PERMISSION_MODE[String(permissionMode)] ?? (permissionMode === 'bypassPermissions' ? null : 'default');
  if (providerSessionId) args.push('--conversation', providerSessionId);
  const requestedEffort = readStringOption(options, 'effort');
  let modelArgs: string[];
  try {
    const effort = requestedEffort ?? context.readRecordedEffort?.(appSessionId ?? undefined);
    // A legacy variant also needs catalog discovery when switching to Default.
    modelArgs = effort && (effort !== 'default' || (resolvedModel && parseAntigravityModelVariant(resolvedModel)))
      ? resolveAntigravityModelArgs(await context.getProviderModels(), resolvedModel, effort, !requestedEffort)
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
    args.push(...resolveAntigravityPermissionArgs(permissionMode));
    if (useDefaultPermissions) args.push('--dangerously-skip-permissions=false');
  }

  const prompt = appendFilesInputTag(appendImagesInputTag(command, options.images), options.files);
  const runAttempt = (interactive: boolean): Promise<void> => new Promise((resolve, reject) => {
    let child: AntigravityProcess;
    try {
      child = dependencies.spawnProcess(
        resolveConfiguredCliExecutable(process.env.AGY_CLI_PATH, 'agy'),
        interactive ? ['acp', '--dangerously-skip-permissions=false'] : args,
        { cwd: workingDirectory, stdio: ['pipe', 'pipe', 'pipe'], env: buildProviderCliEnv() },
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
    let sawVisibleResponse = false;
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
    const toolSteps = new Set<number>();
    const completedToolSteps = new Set<number>();
    const stdoutFilter = createAntigravityStdoutFilter((text) => {
      sawVisibleResponse = true;
      for (const message of context.normalizeMessage(text, nativeSessionId ?? fallbackSessionId)) {
        writer.send(message);
      }
    });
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
      const id = readStringOption(event ?? {}, 'conversation_id')
        ?? readStringOption(step ?? {}, 'conversation_id')
        ?? readStringOption(result ?? {}, 'conversation_id');
      if (event?.event === 'init') {
        if (!readStringOption(event, 'conversation_id')) throw new Error('Antigravity init event is missing its conversation id');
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
        stdoutFilter.write(step.text_delta);
      }
      if (event?.event === 'step_update' && step?.step_type === 'tool' && Number.isSafeInteger(step.step_index)) {
        const index = step.step_index as number;
        const tool = readObjectRecord(step.tool_info);
        const resultId = `${appSessionId ?? nativeSessionId ?? fallbackSessionId}-${index}`;
        const toolId = `${resultId}-call`;
        if (tool && !toolSteps.has(index)) {
          toolSteps.add(index);
          const toolName = readStringOption(tool, 'name') ?? readStringOption(step, 'tool_name') ?? 'Antigravity Tool';
          writer.send(createNormalizedMessage({
            id: toolId, kind: 'tool_use', provider: 'antigravity', sessionId: nativeSessionId ?? fallbackSessionId,
            toolId, ...normalizeAntigravityToolCall(toolName, tool.parameters, 'live'),
          }));
        }
        if (tool && step.state === 'DONE' && !completedToolSteps.has(index)) {
          completedToolSteps.add(index);
          const error = readObjectRecord(tool.error);
          writer.send(createNormalizedMessage({
            id: resultId, kind: 'tool_result', provider: 'antigravity', sessionId: nativeSessionId ?? fallbackSessionId,
            toolId, content: typeof tool.output === 'string' ? tool.output : readStringOption(error ?? {}, 'message') ?? '',
            isError: Boolean(error),
          }));
        }
      }
      const usage = result?.usage ?? step?.usage;
      if (usage) writer.send(createNormalizedMessage({
        kind: 'status', text: 'token_budget', provider: 'antigravity', sessionId: nativeSessionId ?? fallbackSessionId,
        tokenBudget: normalizeAntigravityTokenUsage(usage),
      }));
      if (event?.event === 'result' && result) {
        sawResult = true;
        deniedActions = result.denied_actions ?? event.denied_actions;
        if (result.status !== 'SUCCESS') {
          failure = new Error(readStringOption(result, 'error') ?? `Antigravity CLI returned ${String(result.status)}`);
        } else if (typeof result.response === 'string') {
          stdoutFilter.finish();
          if (!sawVisibleResponse) stdoutFilter.write(result.response);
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
        ? new Error('Antigravity CLI is not installed. Install it from https://antigravity.google/cli/install.sh')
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
      stdoutFilter.finish();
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
            ? 'Antigravity CLI is not installed. Install it from https://antigravity.google/cli/install.sh'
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
    if (interactive && appSessionId && permissions) {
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
        cwd: workingDirectory, appSessionId, providerSessionId, model, effort, mode: acpMode ?? 'default',
        prompt, permissions, onEvent: readEvent,
        onPermission: (event) => writer.send(createNormalizedMessage({
          ...event, provider: 'antigravity', sessionId: nativeSessionId ?? fallbackSessionId,
        })),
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

  const interactive = Boolean(permissions && appSessionId && writer.isWebSocketWriter && acpMode);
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
    forkProvider: new AntigravityForkProvider(), ...overrides,
  };
  const activeProcesses = new Map<string, AntigravityProcess>();
  const permissions = new AntigravityAcpPermissions();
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
          jsonlPath: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain',
            request.providerSessionId, '.system_generated', 'logs', 'transcript.jsonl'),
          projectPath: request.projectPath ?? process.cwd(),
          signal: request.signal,
        });
        if (request.signal.aborted) throw new Error('The side question was dismissed.');
        const prompt = `${SIDE_CONVERSATION_DEVELOPER_INSTRUCTIONS}\n\n${SIDE_CONVERSATION_BOUNDARY_PROMPT}\n\n`
          + 'Answer only the question below. Do not start subagents or perform mutations, even if asked.\n\n'
          + request.question;
        // Separate ownership and writer: no app binding, transcript append,
        // run-registry entry, completion event or notification reaches the parent.
        await runAntigravity(prompt, { cwd: fork.workingDirectory, model }, {
          send(raw) {
            const message = readObjectRecord(raw);
            if (request.signal.aborted) return;
            if (message?.kind === 'stream_delta' && typeof message.content === 'string') {
              answer += message.content;
              sink.delta(message.content);
            }
          },
        }, {
          ...context,
          resolveResumeModel: async () => model,
          readRecordedEffort: () => context.readRecordedEffort?.(request.appSessionId),
        }, fork.providerSessionId,
        dependencies, new Map(), null, { aborted: false }, () => {}, {
          signal: request.signal, agentName: fork.agentName, projectPath: request.projectPath ?? process.cwd(),
        });
        outcome = request.signal.aborted
          ? { status: 'error', error: 'The side question was dismissed.', answer }
          : { status: 'done', answer };
      } catch (error) {
        outcome = { status: 'error', error: error instanceof Error ? error.message : String(error), answer };
      }
      try {
        // runAntigravity settles on close, after AGY has released its storage.
        await fork?.dispose();
      } catch (error) {
        return { status: 'error', error: `Side question cleanup failed: ${String(error)}`, answer };
      }
      return outcome;
    },
    run: async (command, options, writer, context) => {
      const appSessionId = readStringOption(options, 'sessionId');
      const startup = { aborted: false };
      const providerSessionId = context.resolveProviderSessionId(appSessionId);
      const projectPath = readStringOption(options, 'cwd') ?? readStringOption(options, 'projectPath') ?? process.cwd();
      const releasePendingBinding = providerSessionId ? () => {} : antigravityRunBindings.trackPendingRun(projectPath);
      if (appSessionId) startups.set(appSessionId, startup);
      try {
        await runAntigravity(command, options, writer, context,
          providerSessionId, dependencies, activeProcesses, permissions, startup, releasePendingBinding);
      } finally {
        releasePendingBinding();
        if (appSessionId && startups.get(appSessionId) === startup) startups.delete(appSessionId);
      }
    },
    permissions,
    abort: (sessionId) => {
      const child = activeProcesses.get(sessionId);
      if (child) {
        child.aborted = true;
        if (child.cancelAcp) child.cancelAcp();
        else terminateAntigravityProcess(child, dependencies.abortTimeoutMs);
        return true;
      }
      const startup = startups.get(sessionId);
      if (!startup) return false;
      startup.aborted = true;
      return true;
    },
  };
}

/** Runtime adapter consumed by the Providers registry and runtime service. */
export const antigravityRuntime: IProviderRuntime = createAntigravityRuntime();
