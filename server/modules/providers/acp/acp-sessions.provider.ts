import { readFile } from 'node:fs/promises';

import type { IProviderSessions } from '@/shared/interfaces.js';
import type { FetchHistoryOptions, FetchHistoryResult, LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage, sliceTailPage } from '@/shared/utils.js';

import { acpTranscript, normalizeAcpUpdate } from './acp-runtime.js';

function normalizeStoredMessage(message: NormalizedMessage): NormalizedMessage {
  if (message.kind !== 'tool_result' || message.content !== undefined) return message;

  const legacyResult = message.toolResult;
  return {
    ...message,
    content: legacyResult?.content ?? '',
    isError: legacyResult?.isError ?? message.isError,
    toolUseResult: legacyResult?.toolUseResult ?? message.toolUseResult,
  };
}

function collapseStreamMessages(provider: LLMProvider, messages: NormalizedMessage[], sessionId: string): NormalizedMessage[] {
  const collapsed: NormalizedMessage[] = [];
  const toolUseIndexes = new Map<string, number>();
  let text = '';
  let timestamp: string | undefined;
  const flush = () => {
    if (!text) return;
    collapsed.push(createNormalizedMessage({
      kind: 'text', role: 'assistant', content: text, timestamp,
      sessionId, provider,
    }));
    text = '';
    timestamp = undefined;
  };
  for (const message of messages) {
    if (message.kind === 'stream_delta') {
      timestamp ??= message.timestamp;
      text += message.content ?? '';
      continue;
    }
    if (message.kind === 'stream_end') {
      flush();
      continue;
    }
    flush();
    if (!['session_created', 'status', 'complete'].includes(message.kind)) {
      if (message.kind === 'tool_use' && message.toolId) {
        const existingIndex = toolUseIndexes.get(message.toolId);
        if (existingIndex !== undefined) {
          const existing = collapsed[existingIndex]!;
          collapsed[existingIndex] = {
            ...existing,
            toolInput: message.toolInput ?? existing.toolInput,
            status: message.status ?? existing.status,
          };
          continue;
        }
        toolUseIndexes.set(message.toolId, collapsed.length);
      }
      if (message.kind === 'tool_result' && message.toolId) {
        // Transcripts written before tool_use carried its final status still
        // end a call with an in_progress card; its result settles it.
        const useIndex = toolUseIndexes.get(message.toolId);
        const use = useIndex === undefined ? undefined : collapsed[useIndex];
        if (use && (use.status === undefined || use.status === 'pending' || use.status === 'in_progress')) {
          collapsed[useIndex!] = { ...use, status: message.status ?? (message.isError ? 'failed' : 'completed') };
        }
      }
      collapsed.push({ ...message, sessionId });
    }
  }
  flush();
  return collapsed;
}

/**
 * History of an ACP session, read from the transcript CloudCLI writes while it
 * runs. Agents' own conversation stores are private formats, so CloudCLI-owned
 * transcripts are the source of truth.
 */
export class AcpSessionsProvider implements IProviderSessions {
  private readonly provider: LLMProvider;

  constructor(provider: LLMProvider) {
    this.provider = provider;
  }

  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    if (raw && typeof raw === 'object' && 'sessionUpdate' in raw) {
      return normalizeAcpUpdate(this.provider, sessionId ?? '', raw as Parameters<typeof normalizeAcpUpdate>[2]);
    }
    return [];
  }

  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const providerSessionId = options.providerSessionId ?? sessionId;
    let messages: NormalizedMessage[] = [];
    try {
      const contents = await readFile(options.transcriptPath ?? acpTranscript.path(providerSessionId), 'utf8');
      messages = contents.split('\n').filter(Boolean).flatMap((line) => {
        try { return [normalizeStoredMessage(JSON.parse(line) as NormalizedMessage)]; } catch { return []; }
      });
    } catch {
      // No transcript yet (or unreadable): the session has no history CloudCLI can show.
    }
    messages = collapseStreamMessages(this.provider, messages, sessionId);
    const offset = Math.max(0, options.offset ?? 0);
    const limit = options.limit === undefined ? 100 : options.limit;
    const { page, hasMore } = sliceTailPage(messages, limit, offset);
    return { messages: page, total: messages.length, hasMore, offset, limit };
  }
}
