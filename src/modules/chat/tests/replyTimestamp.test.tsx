import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { describe, it } from 'vitest';

import '@/modules/i18n';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ChatMessage } from '@/shared/types';

/**
 * Tool calls, reasoning and replies are all `assistant` rows, so a reply that
 * comes after a tool card is "grouped" with it. The time used to be drawn only
 * on the first row of a group, which left most replies of a tool-using turn
 * without one.
 */

const REPLY_AT = '2026-08-19T12:34:56.000Z';
const time = new Date(REPLY_AT).toLocaleTimeString();

const renderAfter = (prevMessage: ChatMessage | null) => render(
  <UiPreferencesProvider>
    <MessageComponent
      message={{ type: 'assistant', content: 'Done: the tests pass.', timestamp: REPLY_AT }}
      prevMessage={prevMessage}
      createDiff={() => []}
      provider="claude"
    />
  </UiPreferencesProvider>,
);

describe('the time under an assistant reply', () => {
  it('is shown on a reply that follows a tool card', () => {
    const { container } = renderAfter({
      type: 'assistant',
      content: '',
      timestamp: '2026-08-19T12:34:50.000Z',
      isToolUse: true,
      toolName: 'Bash',
      toolInput: '{"command":"npm test"}',
    } as ChatMessage);
    assert.ok(container.textContent?.includes(time), 'the grouped reply shows its time');
  });

  it('is shown on a reply that follows another reply', () => {
    const { container } = renderAfter({ type: 'assistant', content: 'Running the tests.', timestamp: '2026-08-19T12:34:40.000Z' });
    assert.ok(container.textContent?.includes(time));
  });

  it('is still shown on the first row of a turn', () => {
    const { container } = renderAfter({ type: 'user', content: 'Run the tests', timestamp: '2026-08-19T12:34:30.000Z' });
    assert.ok(container.textContent?.includes(time));
  });
});
