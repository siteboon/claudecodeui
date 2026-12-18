import { readJsonRecord } from '@/shared/index.js';

/** One row of `GET /api/agent/sessions/:sessionId/messages`: clean text, or a one-line tool summary. */
type AgentSessionMessage = {
  id: string;
  role: 'user' | 'assistant';
  kind: 'text' | 'tool_summary';
  timestamp: string | null;
  text: string;
};

// Used by filterSessionMessages below; exported for the module tests.
/**
 * Formats one provider tool-use row into a compact single-line summary without
 * exposing raw stdout/stderr or large file payloads.
 */
export function summarizeToolMessage(msg: Record<string, unknown>): string | null {
  const rawName = typeof msg.toolName === 'string' ? msg.toolName.trim() : '';
  if (!rawName) return null;
  const name = rawName.replace(/^mcp__([^_]+(?:_[^_]+)*)__/, '');
  const input = readJsonRecord(msg.toolInput) ?? {};
  const clip = (val: unknown, max: number) => {
    const text = (typeof val === 'string' ? val : '').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const hasResult = msg.toolResult !== undefined && msg.toolResult !== null;
  const isError = Boolean((msg.toolResult as Record<string, unknown> | undefined)?.isError || msg.isError);
  const rawStatus = typeof msg.status === 'string' ? msg.status.trim().toLowerCase() : '';
  const status = rawStatus === 'cancelled' || rawStatus === 'aborted'
    ? 'cancelled'
    : isError || rawStatus === 'failed' || rawStatus === 'error'
      ? 'failed'
      : hasResult || rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'ok'
        ? 'ok'
        : 'running';

  if (/^(edit|write|notebookedit|edit_file|write_file|replace_file_content|multi_replace_file_content|apply_patch)$/i.test(name)) {
    const filePath = clip(input.file_path ?? input.filePath ?? input.path ?? input.Path ?? input.TargetFile, 120);
    // Only a completed edit reads as plain "edited"; running, failed and cancelled ones say so.
    const suffix = status === 'ok' ? '' : ` (${status})`;
    return filePath ? `[edited ${filePath}${suffix}]` : `[edited file${suffix}]`;
  }
  if (/^(bash|shell|run_command|exec_command|terminal)$/i.test(name)) {
    const cmd = clip(input.command ?? input.CommandLine ?? input.cmd, 100);
    return cmd ? `[command ${cmd} (${status})]` : `[command (${status})]`;
  }
  const target = clip(input.file_path ?? input.filePath ?? input.path ?? input.Path ?? input.pattern ?? input.query ?? input.url ?? input.worker, 100);
  return target ? `[tool ${name} ${target}${isError ? ' (failed)' : ''}]` : `[tool ${name}${isError ? ' (failed)' : ''}]`;
}

// Used by the Agent router's session messages endpoint.
/**
 * Filters provider transcript rows down to clean user/assistant text messages
 * (plus optional one-line tool summaries), stripping thinking/reasoning blocks,
 * raw tool output, and binary attachments.
 */
export function filterSessionMessages(rawMessages: unknown[], includeToolSummary: boolean): AgentSessionMessage[] {
  const out: AgentSessionMessage[] = [];
  for (const entry of rawMessages) {
    if (!entry || typeof entry !== 'object') continue;
    const msg = entry as Record<string, unknown>;
    const id = typeof msg.id === 'string' ? msg.id : String(out.length + 1);
    const timestamp = typeof msg.timestamp === 'string' ? msg.timestamp : null;
    if (msg.kind === 'text' && (msg.role === 'user' || msg.role === 'assistant')) {
      if (msg.contextCleared || msg.isLocalCommandStdout) continue;
      const text = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (!text) continue;
      out.push({ id, role: msg.role, kind: 'text', timestamp, text });
    } else if (includeToolSummary && msg.kind === 'tool_use') {
      const summary = summarizeToolMessage(msg);
      if (summary) out.push({ id, role: 'assistant', kind: 'tool_summary', timestamp, text: summary });
    }
  }
  return out;
}
