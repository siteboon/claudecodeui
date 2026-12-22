import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage } from '@/shared/types';

const sessionMessages = vi.hoisted(() => vi.fn());

vi.mock('@/shared/api', () => ({
  api: { providers: { sessionMessages } },
}));

const sessionId = 'session-1';

function row(id: string, content: string, timeMs: number, role: 'user' | 'assistant' = 'assistant'): NormalizedMessage {
  return { id, kind: 'text', role, content, sessionId, provider: 'codex', timestamp: new Date(timeMs).toISOString() };
}

function returnHistory(messages: NormalizedMessage[]) {
  sessionMessages.mockResolvedValue({
    ok: true,
    json: async () => ({ data: { messages, total: messages.length, hasMore: false } }),
  });
}

async function load(messages: NormalizedMessage[]) {
  returnHistory(messages);
  const { result } = renderHook(() => useSessionStore());
  await act(async () => {
    await result.current.fetchFromServer(sessionId, { offset: 0, limit: 20 });
  });

  return {
    append(...rows: NormalizedMessage[]) {
      act(() => {
        rows.forEach((message) => result.current.appendRealtime(sessionId, message));
      });
    },
    async refresh(rows: NormalizedMessage[]) {
      returnHistory(rows);
      await act(async () => {
        await result.current.refreshLatestFromServer(sessionId);
      });
    },
    async replacePage(messages: NormalizedMessage[]) {
      sessionMessages.mockResolvedValue({
        ok: true,
        json: async () => ({ data: { messages, total: messages.length + 2, hasMore: true } }),
      });
      await act(async () => {
        await result.current.fetchFromServer(sessionId, { offset: 0, limit: 20 });
      });
    },
    ids() {
      return result.current.getMessages(sessionId).map(({ id }) => id);
    },
  };
}

beforeEach(() => { sessionMessages.mockReset(); });

it('keeps one row per saved Codex response when earlier SDK events are replayed', async () => {
  const user = row('prompt', 'Check the result', 1000, 'user');
  const progress = row('msg_progress', 'I will check', 2000);
  const answer = row('msg_answer', 'Confirmed', 4000);
  const reasoning = { ...row('reasoning', 'Checked the output', 2010), kind: 'thinking' } as const;
  const store = await load([user, progress, reasoning, answer]);

  store.append(
    row('codex-live:run:item_1', 'I will check', 2020),
    row('codex-live:run:item_2', 'Confirmed', 4020),
    row('codex-live:run:item_2', 'Confirmed', 4020),
  );
  expect(store.ids()).toEqual(['prompt', 'msg_progress', 'reasoning', 'msg_answer']);
});

it('keeps only the saved copy after refresh and preserves the next unsaved response', async () => {
  const user = row('prompt', 'Check both results', 1000, 'user');
  const first = row('codex-live:run:item_1', 'Confirmed', 2010);
  const second = row('codex-live:run:item_2', 'Confirmed', 3010);
  const savedFirst = row('msg_first', 'Confirmed', 2000);
  const savedSecond = row('msg_second', 'Confirmed', 3000);
  const store = await load([user]);

  store.append(first, first, second);
  expect(store.ids()).toEqual(['prompt', first.id, second.id]);

  await store.refresh([user, savedFirst]);
  store.append(first);
  expect(store.ids()).toEqual(['prompt', savedFirst.id, second.id]);

  await store.refresh([user, savedFirst, savedSecond]);
  store.append(first, second);
  expect(store.ids()).toEqual(['prompt', savedFirst.id, savedSecond.id]);
});

it.each([false, true])('matches repeated Codex replies one-to-one with reversed delivery: %s', async (reversed) => {
  const user = row('prompt', 'Check the results', 1000, 'user');
  const savedFirst = row('msg_first', 'Confirmed', 2000);
  const savedSecond = row('msg_second', 'Confirmed', 5000);
  const first = row('codex-live:run:item_1', 'Confirmed', 4000);
  const second = row('codex-live:run:item_2', 'Confirmed', 8000);
  const unsaved = row('codex-live:run:item_3', 'Confirmed', 10001);
  const store = await load([user, savedFirst, savedSecond]);

  store.append(...(reversed ? [second, first] : [first, second]), unsaved);

  expect(store.ids()).toEqual([user.id, savedFirst.id, savedSecond.id, unsaved.id]);
});

it('keeps the farther live reply visible when only the closer one has a saved copy', async () => {
  const user = row('prompt', 'Check the results', 1000, 'user');
  const unsaved = row('codex-live:run:item_1', 'Confirmed', 2000);
  const echoed = row('codex-live:run:item_2', 'Confirmed', 4990);
  const saved = row('msg_answer', 'Confirmed', 5000);
  const store = await load([user]);
  store.append(unsaved, echoed);

  await store.refresh([user, saved]);
  expect(store.ids()).toEqual([user.id, unsaved.id, saved.id]);

  await store.refresh([user]);
  store.append(echoed);
  expect(store.ids()).toEqual([user.id, unsaved.id]);
});

it('does not use an earlier turn with the same text to discard a new Codex response', async () => {
  const priorUser = row('first-prompt', 'First check', 1000, 'user');
  const priorAnswer = row('msg_previous', 'Confirmed', 2000);
  const newUser = row('second-prompt', 'Check again', 2500, 'user');
  const store = await load([priorUser, priorAnswer, newUser]);

  store.append(row('codex-live:new-run:item_1', 'Confirmed', 3010));
  expect(store.ids()).toEqual(['first-prompt', 'msg_previous', 'second-prompt', 'codex-live:new-run:item_1']);
});

it('uses the persisted row when the live source supplies the same ID', async () => {
  const user = row('prompt', 'Check the result', 1000, 'user');
  const saved = row('msg_answer', 'Confirmed', 2000);
  const store = await load([user, saved]);

  store.append(row(saved.id, 'Confirmed', 2010));
  expect(store.ids()).toEqual(['prompt', 'msg_answer']);
});

it('shows a saved response ID only once even when its copies are separated', async () => {
  const saved = row('msg_answer', 'Confirmed', 2000);
  const other = row('msg_other', 'Confirmed', 3000);
  const store = await load([saved, other, saved]);
  expect(store.ids()).toEqual(['msg_answer', 'msg_other']);
});

it('keeps a truncated Codex response hidden through full refreshes and replays', async () => {
  const user = row('prompt', 'Check both results', 1000, 'user');
  const saved = row('msg_saved', 'Confirmed', 2000);
  const echoed = row('codex-live:first:item_0', 'Confirmed', 2010);
  const unsaved = row('codex-live:second:item_0', 'Confirmed', 3010);
  const store = await load([user]);
  store.append(echoed, unsaved);

  await store.refresh([user, saved]);
  expect(store.ids()).toEqual([user.id, saved.id, unsaved.id]);

  await store.refresh([user]);
  expect(store.ids()).toEqual([user.id, unsaved.id]);

  store.append(echoed);
  await store.refresh([user]);
  expect(store.ids()).toEqual([user.id, unsaved.id]);
});

it('keeps matched replies hidden when a partial page omits their saved rows', async () => {
  const user = row('prompt', 'Check', 1000, 'user');
  const saved = row('msg_saved', 'Done', 2000);
  const live = row('codex-live:run:item_1', 'Done', 2100);
  const pending = row('codex-live:run:item_2', 'Pending', 4100);
  const later = row('later', 'More', 4000);
  const store = await load([user, saved]);
  store.append(live, pending);
  expect(store.ids()).toEqual([user.id, saved.id, pending.id]);

  await store.replacePage([later]);
  store.append(live);
  expect(store.ids()).toEqual([later.id, pending.id]);
  await store.refresh([user, saved, later]);
  expect(store.ids()).toEqual([user.id, saved.id, later.id, pending.id]);
});

it('pairs delayed Codex completions within their turn', async () => {
  const user = row('prompt', 'Check', 1000, 'user');
  const saved = row('msg_saved', 'Done', 2000);
  const store = await load([user, saved]);
  store.append(row('codex-live:run:item_1', 'Done', 8000));
  expect(store.ids()).toEqual([user.id, saved.id]);
});

it('pairs a saved Codex plan with its live card separately from assistant text', async () => {
  const user = row('prompt', 'Plan', 1000, 'user');
  const plan = { plan: '# Ship it' };
  const live = {
    ...row('codex-live:run:item_1', '', 2100),
    kind: 'tool_use', toolName: 'ExitPlanMode', toolInput: plan, toolId: 'codex-live:run:item_1',
  } as const;
  const saved = { ...live, id: 'saved', toolId: 'msg_plan', toolInput: JSON.stringify(plan) };
  const prose = row('codex-live:run:item_2', plan.plan, 2200);
  const store = await load([user]);
  store.append(live, prose);
  await store.refresh([user, saved]);
  expect(store.ids()).toEqual([user.id, saved.id, prose.id]);
});

it('keeps a saved reply claimed after live buffer eviction', async () => {
  const user = row('prompt', 'Check twice', 1000, 'user');
  const saved = row('msg_first', 'Done', 2000);
  const first = row('codex-live:run:item_1', 'Done', 2100);
  const second = row('codex-live:run:item_2', 'Done', 9000);
  const store = await load([user, saved]);
  store.append(first);
  expect(store.ids()).toEqual([user.id, saved.id]);

  store.append(...Array.from({ length: 500 }, (_, index) => ({
    ...row(`progress-${index}`, 'Working', 3000 + index), kind: 'thinking' as const,
  })));
  store.append(second);
  expect(store.ids()).toContain(second.id);

  store.append(first);
  expect(store.ids()).not.toContain(first.id);
  expect(store.ids()).toContain(second.id);
  await store.refresh([user, saved, row('msg_second', 'Done', 8900)]);
  expect(store.ids()).not.toContain(second.id);
  expect(store.ids()).toContain('msg_second');
});
