import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';

import type { NormalizedMessage } from '@/shared/types';

const sessionMessages = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionMessages: (...args: unknown[]) => sessionMessages(...args),
    },
  },
}));

beforeEach(() => {
  sessionMessages.mockReset();
});

afterEach(() => {
  vi.resetModules();
});

describe('useSessionStore tool_use reconciliation across server and realtime messages', () => {
  it('merges a terminal live tool_use update onto a tool call already loaded from history without duplicating cards', async () => {
    const historyToolCall: NormalizedMessage = {
      id: 'srv-tool-1',
      kind: 'tool_use',
      provider: 'antigravity',
      sessionId: 'session-1',
      toolId: 'call-42',
      toolName: 'Run command',
      toolInput: { command: 'npm test' },
      status: 'in_progress',
      timestamp: '2026-01-01T00:00:01.000Z',
    };
    sessionMessages.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: { messages: [historyToolCall], total: 1, hasMore: false },
      }),
    });

    const { useSessionStore } = await import('@/modules/chat/hooks/useSessionStore');
    const view = renderHook(() => useSessionStore());
    await act(async () => {
      await view.result.current.fetchFromServer('session-1', { limit: 20, offset: 0 });
    });

    // ACP emits a terminal tool_use update with a fresh message id and no toolName/toolInput.
    act(() => {
      view.result.current.appendRealtime('session-1', {
        id: 'live-settle-2',
        kind: 'tool_use',
        provider: 'antigravity',
        sessionId: 'session-1',
        toolId: 'call-42',
        status: 'completed',
        timestamp: '2026-01-01T00:00:05.000Z',
      });
    });

    const merged = view.result.current.getMessages('session-1');
    const toolUses = merged.filter((message) => message.kind === 'tool_use');
    assert.equal(toolUses.length, 1);
    assert.equal(toolUses[0]?.id, 'srv-tool-1');
    assert.equal(toolUses[0]?.timestamp, '2026-01-01T00:00:01.000Z');
    assert.equal(toolUses[0]?.toolName, 'Run command');
    assert.deepEqual(toolUses[0]?.toolInput, { command: 'npm test' });
    assert.equal(toolUses[0]?.status, 'completed');
  });
});
