import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test, vi } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { ThemeProvider } from '@/shared/context/ThemeContext';

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({ openFileInEditor: vi.fn(), openDirectory: vi.fn() }),
}));

// A Hebrew reply that opens a paragraph with an English name: the message-level
// dir="auto" resolves from the first strong character of the whole reply, so
// every block has to choose its own direction.
const hebrewReply = [
  '# MacGyver סיכום',
  '',
  'MacGyver סיים את המשימה בהצלחה.',
  '',
  'סיכום המשימות:',
  '',
  '- סעיף ראשון',
  '- MacGyver סעיף שני',
  '',
  '1. שלב ראשון',
  '2. שלב שני',
  '',
  '> ציטוט בעברית',
  '',
  '| שם | סטטוס |',
  '| --- | --- |',
  '| MacGyver | הושלם |',
  '',
  '```ts',
  'const x = 1;',
  '```',
].join('\n');

test('each markdown block of a Hebrew reply picks its own direction', () => {
  const { container } = render(<Markdown>{hebrewReply}</Markdown>);
  const blocks = Array.from(container.querySelectorAll('p, div.mb-2, ul, ol, blockquote, th, td, h1'));
  assert.ok(blocks.length >= 8);
  for (const selector of ['th', 'td', 'h1']) {
    const element = container.querySelector(selector);
    assert.ok(element, selector);
    assert.equal(element.getAttribute('dir'), 'auto', selector);
  }
  for (const selector of ['ul', 'ol', 'blockquote', 'div:has(> table)']) {
    assert.equal(container.querySelector(selector)?.getAttribute('dir'), 'rtl', selector);
  }
  const paragraph = Array.from(container.querySelectorAll('div.mb-2')).find((node) => node.textContent?.startsWith('MacGyver סיים'));
  assert.equal(paragraph?.getAttribute('dir'), 'auto');
});

test('fenced code in a Hebrew reply stays left-to-right', () => {
  const { container } = render(<Markdown>{hebrewReply}</Markdown>);
  const code = container.querySelector('.group');
  assert.ok(code);
  assert.ok(code.textContent?.includes('const x = 1;'));
  assert.equal(code.getAttribute('dir'), 'ltr');
});

test('list indentation and quote bar follow the writing direction', () => {
  const { container } = render(<Markdown>{hebrewReply}</Markdown>);
  for (const selector of ['ul', 'ol', 'blockquote']) {
    const className = container.querySelector(selector)?.className ?? '';
    assert.ok(!/(^|\s)(pl-|border-l-)/.test(className), `${selector}: ${className}`);
  }
  assert.ok(!/(^|\s)text-left(\s|$)/.test(container.querySelector('th')?.className ?? ''));
});

// dir="auto" skips descendants that carry their own `dir`, so a block whose
// text sits in directed paragraphs or cells needs an explicit direction.
test.each([
  ['loose bullet list', '- סעיף ראשון\n\n- סעיף שני', 'ul', 'rtl'],
  ['loose numbered list', '1. שלב ראשון\n\n2. שלב שני', 'ol', 'rtl'],
  ['Arabic loose list', '- البند الأول\n\n- البند الثاني', 'ul', 'rtl'],
  ['Latin loose list', '- first\n\n- second', 'ul', 'ltr'],
  ['list opening with a number', '- 2024: סעיף ראשון\n\n- סעיף שני', 'ul', 'rtl'],
  ['list opening with an Arabic letter mark', '- \u061c-\u0661\u0662\u0663 USD\n\n- \u061c-\u0664\u0665 USD', 'ul', 'rtl'],
  ['quote opening with an Arabic letter mark', '> \u061c-\u0661\u0662\u0663 USD', 'blockquote', 'rtl'],
  ['quote with two paragraphs', '> פסקה ראשונה\n>\n> פסקה שנייה', 'blockquote', 'rtl'],
  ['quote holding only a list', '> - סעיף ראשון\n> - סעיף שני', 'blockquote', 'rtl'],
  ['quote opening with fenced code', '> ```\n> npm test\n> ```\n>\n> הסבר', 'blockquote', 'rtl'],
])('%s takes its direction from its text', (_name, markdown, selector, direction) => {
  const { container } = render(<Markdown>{markdown}</Markdown>);
  assert.equal(container.querySelector(selector)?.getAttribute('dir'), direction);
});

test('a quote that links to its source takes its direction from its text', () => {
  const { container } = render(<Markdown onQuoteClick={vi.fn()}>{'> פסקה ראשונה\n>\n> פסקה שנייה'}</Markdown>);
  assert.equal(container.querySelector('blockquote[role="link"]')?.getAttribute('dir'), 'rtl');
});

test('mermaid source in a Hebrew reply stays left-to-right', () => {
  const { container } = render(
    <ThemeProvider>
      <Markdown>{'תרשים:\n\n```mermaid\ngraph TD; A-->B;\n```'}</Markdown>
    </ThemeProvider>,
  );
  const source = container.querySelector('pre');
  assert.ok(source);
  assert.ok(source.textContent?.includes('A-->B'));
  assert.equal(source.closest('[dir]')?.getAttribute('dir'), 'ltr');
});
