import assert from 'node:assert/strict';

import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { i18n } from '@/modules/i18n';
import { useForkFromMessage } from '@/modules/chat/hooks/useForkFromMessage';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';

/**
 * Creating a fork takes a while and nothing changed on screen, so a reader
 * tapped again and got a fork per tap. Only one fork is created at a time
 * now, and its button spins until it exists.
 */

const { forkSession } = vi.hoisted(() => ({ forkSession: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { forkSession } }));

afterEach(async () => {
  forkSession.mockReset();
  await i18n.changeLanguage('en');
});

const message = { type: 'user', content: 'Сделай это', timestamp: new Date(), transcriptAnchorId: 'anchor-1' } as ChatMessage;

test('taps while a fork is being created make no second fork', async () => {
  let finish: (value: unknown) => void = () => {};
  forkSession.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const onForked = vi.fn();
  const { result } = renderHook(() => useForkFromMessage('session-1', onForked, vi.fn()));

  let first: Promise<void> = Promise.resolve();
  act(() => {
    first = result.current.forkFromMessage(message);
    void result.current.forkFromMessage(message);
  });
  assert.equal(result.current.forkingAnchorId, 'anchor-1');
  act(() => { void result.current.forkFromMessage(message); });

  await act(async () => {
    finish({ ok: true, json: async () => ({ data: { sessionId: 'fork-1' } }) });
    await first;
  });
  assert.equal(forkSession.mock.calls.length, 1);
  assert.deepEqual(onForked.mock.calls, [['fork-1']]);
  assert.equal(result.current.forkingAnchorId, null);
});

test('the button of the message being forked spins and waits', async () => {
  await i18n.changeLanguage('ru');
  render(
    <UiPreferencesProvider>
      <MessageComponent
        message={message}
        prevMessage={null}
        createDiff={(() => []) as never}
        provider="claude"
        onForkFromMessage={() => undefined}
        forkingAnchorId="anchor-1"
      />
    </UiPreferencesProvider>,
  );
  const fork = screen.getByRole('button', { name: 'Создаётся ответвление…' });
  assert.equal((fork as HTMLButtonElement).disabled, true);
});

test('a fork that is ready after the reader opened another session does not take them away', async () => {
  let finish: (value: unknown) => void = () => {};
  forkSession.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const onForked = vi.fn();
  const { result, rerender } = renderHook(({ id }) => useForkFromMessage(id, onForked, vi.fn()), { initialProps: { id: 'session-1' } });

  let fork: Promise<void> = Promise.resolve();
  act(() => { fork = result.current.forkFromMessage(message); });
  rerender({ id: 'session-2' });
  await act(async () => {
    finish({ ok: true, json: async () => ({ data: { sessionId: 'fork-1' } }) });
    await fork;
  });
  assert.equal(onForked.mock.calls.length, 0);
});
