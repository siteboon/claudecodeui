import assert from 'node:assert/strict';

import { fireEvent, render } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { buildQuoteBlock } from '@/modules/chat/utils/quoteReply';
import type { QuoteReference } from '@/shared/types';

const { openFileInEditor, openDirectory } = vi.hoisted(() => ({
  openFileInEditor: vi.fn(),
  openDirectory: vi.fn(),
}));

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({ openFileInEditor, openDirectory }),
}));

/**
 * A quote in a sent message is a link back to the reply it was taken from.
 * The renderer's part is to report what was quoted and, for a quote from
 * another session, which one — read off the same markdown the composer wrote.
 */

const onQuoteClick = vi.fn<(reference: QuoteReference) => void>();

beforeEach(() => {
  onQuoteClick.mockClear();
  openFileInEditor.mockClear();
  window.getSelection()?.removeAllRanges();
});

test('clicking a quote reports its text, line by line', () => {
  const content = `${buildQuoteBlock('first line\nsecond line\n\nnext paragraph')}\n\nmy reply`;
  const { container } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{content}</Markdown>);

  fireEvent.click(container.querySelector('blockquote') as HTMLElement);

  assert.deepEqual(onQuoteClick.mock.calls, [[{
    quote: 'first line\nsecond line\nnext paragraph',
    sessionId: null,
  }]]);
});

test('a quote from another session reports that session, without the attribution in its text', () => {
  const content = buildQuoteBlock('the quoted reply', { sessionId: 'ses/01', title: 'Earlier work' });
  const { container } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{content}</Markdown>);

  fireEvent.click(container.querySelector('blockquote') as HTMLElement);

  assert.deepEqual(onQuoteClick.mock.calls, [[{ quote: 'the quoted reply', sessionId: 'ses/01' }]]);
});

test('clicking the attribution link opens the quote once and never as a file', () => {
  const content = buildQuoteBlock('the quoted reply', { sessionId: 'abc', title: 'Earlier work' });
  const { getByText } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{content}</Markdown>);

  const notPrevented = fireEvent.click(getByText('Earlier work'));

  assert.equal(notPrevented, false, 'the browser must not follow the href itself');
  assert.deepEqual(onQuoteClick.mock.calls, [[{ quote: 'the quoted reply', sessionId: 'abc' }]]);
  assert.equal(openFileInEditor.mock.calls.length, 0);
});

test('a quote opens from the keyboard', () => {
  const { container } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{'> quoted text'}</Markdown>);
  const blockquote = container.querySelector('blockquote') as HTMLElement;

  assert.equal(blockquote.tabIndex, 0);
  fireEvent.keyDown(blockquote, { key: 'Enter' });

  assert.deepEqual(onQuoteClick.mock.calls, [[{ quote: 'quoted text', sessionId: null }]]);
});

test('another link inside a quote keeps its own behaviour', () => {
  const { getByText } = render(
    <Markdown breaks onQuoteClick={onQuoteClick}>{'> see [the docs](https://example.com/docs)'}</Markdown>,
  );

  fireEvent.click(getByText('the docs'));

  assert.equal(onQuoteClick.mock.calls.length, 0);
});

test("a session link that came with the quoted text is not taken for the quote's source", () => {
  // The markdown of a link, selected from a code block, renders as a link
  // once it is quoted. It is part of what was said, wherever it points.
  const selected = 'See [the other chat](/session/other) for the plan.';
  const fromAnotherSession = buildQuoteBlock(selected, { sessionId: 'source', title: 'Earlier work' });
  const first = render(<Markdown breaks onQuoteClick={onQuoteClick}>{fromAnotherSession}</Markdown>);

  fireEvent.click(first.container.querySelector('blockquote') as HTMLElement);
  fireEvent.click(first.getByText('the other chat'));

  const reference = { quote: 'See the other chat for the plan.', sessionId: 'source' };
  assert.deepEqual(onQuoteClick.mock.calls, [[reference], [reference]], 'the link leads to the source too, not to "other"');
  first.unmount();
  onQuoteClick.mockClear();

  const second = render(<Markdown breaks onQuoteClick={onQuoteClick}>{buildQuoteBlock(selected)}</Markdown>);
  fireEvent.click(second.container.querySelector('blockquote') as HTMLElement);

  assert.deepEqual(
    onQuoteClick.mock.calls,
    [[{ quote: 'See the other chat for the plan.', sessionId: null }]],
    'and a quote from this session does not gain a source session from it',
  );
});

test('a quoted line that starts with a quote mark still leads to the source session', () => {
  const content = buildQuoteBlock('Run this:\n> npm install', { sessionId: 'source', title: 'Earlier work' });
  const { container, getByText } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{content}</Markdown>);

  assert.equal(container.querySelectorAll('blockquote').length, 1, 'one quote, not a quote inside a quote');
  fireEvent.click(getByText(/npm install/));

  assert.deepEqual(onQuoteClick.mock.calls, [[{ quote: 'Run this:\n> npm install', sessionId: 'source' }]]);
});

test("a code block's Copy button inside a quote copies without opening the quote", () => {
  const content = '> ```sh\n> npm install\n> ```\n>\n> — [Earlier work](/session/source)';
  const { container } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{content}</Markdown>);
  const copyButton = container.querySelector('blockquote button') as HTMLElement;

  assert.equal(copyButton !== null, true, 'the quoted code block has its Copy button');
  fireEvent.click(copyButton);
  fireEvent.keyDown(copyButton, { key: 'Enter' });
  fireEvent.keyDown(copyButton, { key: ' ' });

  assert.equal(onQuoteClick.mock.calls.length, 0);
});

test('a quote keeps its text selectable on small screens', () => {
  const { container } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{'> quoted text'}</Markdown>);
  const blockquote = container.querySelector('blockquote') as HTMLElement;

  // index.css turns selection off for `.cursor-pointer` at phone widths.
  assert.equal(blockquote.classList.contains('cursor-pointer'), false);
});

test('selecting text inside a quote does not open it', () => {
  const { container } = render(<Markdown breaks onQuoteClick={onQuoteClick}>{'> quoted text'}</Markdown>);
  const blockquote = container.querySelector('blockquote') as HTMLElement;
  window.getSelection()?.selectAllChildren(blockquote);

  fireEvent.click(blockquote);

  assert.equal(onQuoteClick.mock.calls.length, 0);
});

test('a blockquote the model wrote is not a link', () => {
  const { container } = render(<Markdown>{'> a passage the model cited'}</Markdown>);
  const blockquote = container.querySelector('blockquote') as HTMLElement;

  assert.equal(blockquote.getAttribute('role'), null);
  assert.equal(blockquote.hasAttribute('tabindex'), false);
});
