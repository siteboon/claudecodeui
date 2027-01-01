import assert from 'node:assert/strict';

import { act, render, screen } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';

const message = { type: 'user', content: 'Do this', timestamp: new Date(), transcriptAnchorId: 'anchor-1' } as ChatMessage;

const renderMessage = (retryDisabled: boolean, onRetry: (message: ChatMessage) => void, shown = message) => render(
  <UiPreferencesProvider>
    <MessageComponent
      message={shown}
      prevMessage={null}
      createDiff={(() => []) as never}
      provider="claude"
      onRetryMessage={onRetry}
      retryDisabled={retryDisabled}
    />
  </UiPreferencesProvider>,
);

test('the reader\'s message offers a Retry, which waits while the chat is answering', () => {
  const onRetry = vi.fn();
  const view = renderMessage(true, onRetry);
  assert.equal((screen.getByRole('button', { name: 'Send again' }) as HTMLButtonElement).disabled, true);
  view.unmount();

  renderMessage(false, onRetry);
  act(() => { screen.getByRole('button', { name: 'Send again' }).click(); });
  assert.deepEqual(onRetry.mock.calls, [[message]]);
});

test('a message of nothing but attachments offers a Retry too', () => {
  const onRetry = vi.fn();
  const files = { ...message, content: '', files: [{ path: '/stored/a.txt', name: 'a.txt' }] } as ChatMessage;
  const view = renderMessage(true, onRetry, files);
  assert.equal((screen.getByRole('button', { name: 'Send again' }) as HTMLButtonElement).disabled, true);
  view.unmount();

  renderMessage(false, onRetry, files);
  act(() => { screen.getByRole('button', { name: 'Send again' }).click(); });
  assert.deepEqual(onRetry.mock.calls, [[files]]);
});
