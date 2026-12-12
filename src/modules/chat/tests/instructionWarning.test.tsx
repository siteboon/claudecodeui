import assert from 'node:assert/strict';

import { render, screen, within } from '@testing-library/react';
import { test } from 'vitest';

import '@/modules/i18n';
import { buildTranscriptMarkdown } from '@/modules/chat/export/buildTranscriptMarkdown';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import type { NormalizedMessage } from '@/shared/types';

test('renders and exports a Codex instruction warning separately from a turn error', () => {
  const warningText = 'Combined user instructions exceed the configured project instruction budget.';
  const errorText = 'Connection closed unexpectedly';
  const warning: NormalizedMessage = {
    id: 'warning',
    sessionId: 'session',
    provider: 'codex',
    timestamp: '2026-12-12T21:12:45+09:00',
    kind: 'warning',
    content: warningText,
  };
  const failure: NormalizedMessage = {
    ...warning,
    id: 'error',
    kind: 'error',
    content: errorText,
  };
  const [warningRow, failureRow] = normalizedToChatMessages([warning, failure]);
  render(
    <>
      <MessageComponent message={warningRow} prevMessage={null} createDiff={() => []} provider="codex" />
      <MessageComponent message={failureRow} prevMessage={warningRow} createDiff={() => []} provider="codex" />
    </>,
  );

  const notice = within(screen.getByRole('status'));
  assert.ok(notice.getByText('Warning'));
  assert.ok(notice.getByText(warningText));
  assert.equal(notice.queryByText('Error') === null, true);
  assert.ok(screen.getByText('Error'));
  assert.ok(screen.getByText(errorText));

  const markdown = buildTranscriptMarkdown({
    messages: [warningRow, failureRow],
    sessionTitle: 'Codex session',
    provider: 'codex',
    exportedAt: new Date(warning.timestamp),
    createDiff: () => [],
  });
  assert.match(markdown, /### Warning\n\n```\nCombined user instructions/);
  assert.match(markdown, /### Error\n\n```\nConnection closed unexpectedly/);
});
