import { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import type * as SharedApiModule from '@/shared/api';
import QuoteAnnotations from '@/modules/chat/composer/QuoteAnnotations';
import { useQuoteAnnotations } from '@/modules/chat/hooks/useQuoteAnnotations';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import QuoteSelectionButton from '@/modules/chat/transcript/QuoteSelectionButton';
import { resetChatDrafts } from '@/shared/chatDrafts';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { LLMProvider } from '@/shared/types';

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof SharedApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      user: { ...actual.api.user, saveDraft: vi.fn(async () => new Response('{}')) },
    },
  };
});

function TestChat({ scope = 'session-a', provider = 'claude' }: { scope?: string; provider?: LLMProvider }) {
  const transcriptRef = createRef<HTMLDivElement>();
  const { annotations, add, remove, setComment, prepare } = useQuoteAnnotations(scope);
  return (
    <UiPreferencesProvider>
      <div ref={transcriptRef}>
        <MessageComponent
          message={{ type: 'assistant', content: 'First answer\n\nSecond paragraph', timestamp: new Date() }}
          prevMessage={null}
          createDiff={() => []}
          provider={provider}
        />
        <MessageComponent
          message={{ type: 'assistant', content: 'Another answer', timestamp: new Date() }}
          prevMessage={null}
          createDiff={() => []}
          provider={provider}
        />
        <div data-testid="user">User message</div>
      </div>
      <QuoteSelectionButton transcriptRef={transcriptRef} onAddQuote={add} />
      <QuoteAnnotations annotations={annotations} onChangeComment={setComment} onRemove={remove} />
      <output data-testid="submitted">{prepare('My question').content}</output>
    </UiPreferencesProvider>
  );
}

function selectText(node: Node, start = 0, end = node.textContent?.length ?? 0) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent(document, new Event('selectionchange'));
}

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ top: 100, bottom: 120, left: 80, right: 180, width: 100, height: 20 }),
  });
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  resetChatDrafts();
});

test.each(['claude', 'codex', 'cursor', 'opencode'] as const)(
  'attaches a selected %s reply and preserves its optional comment', (provider) => {
    render(<TestChat provider={provider} />);
    const text = screen.getByText('First answer').firstChild!;
    selectText(text, 0, 5);
    fireEvent.click(screen.getByRole('button', { name: 'Add quote' }));

    expect(screen.getByRole('button', { name: /Quotes 1/ })).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'Comment on quote' }), {
      target: { value: 'Please explain this.' },
    });
    expect(screen.getByTestId('submitted').textContent).toBe(
      'Quote 1:\n> First\nComment: Please explain this.\n\nMy question',
    );
  },
);

test('manages several excerpts and keeps them isolated to their session', () => {
  const view = render(<TestChat />);
  selectText(screen.getByText('First answer').firstChild!, 0, 5);
  fireEvent.click(screen.getByRole('button', { name: 'Add quote' }));
  selectText(screen.getByText('Another answer').firstChild!, 0, 7);
  fireEvent.click(screen.getByRole('button', { name: 'Add quote' }));

  expect(screen.getByRole('button', { name: /Quotes 2/ })).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: 'Remove quote' })[0]!);
  expect(screen.getByTestId('submitted').textContent).toBe('Quote 1:\n> Another\n\nMy question');

  view.rerender(<TestChat scope="session-b" />);
  expect(screen.getByTestId('submitted').textContent).toBe('My question');
  view.rerender(<TestChat scope="session-a" />);
  expect(screen.getByTestId('submitted').textContent).toBe('Quote 1:\n> Another\n\nMy question');
});

test('does not offer an action for user text or a selection across two answers', () => {
  render(<TestChat />);
  selectText(screen.getByTestId('user').firstChild!);
  expect(screen.queryByRole('button', { name: 'Add quote' })).toBeNull();

  const start = screen.getByText('First answer').firstChild!;
  const end = screen.getByText('Another answer').firstChild!;
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, 3);
  act(() => {
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  expect(screen.queryByRole('button', { name: 'Add quote' })).toBeNull();
});
