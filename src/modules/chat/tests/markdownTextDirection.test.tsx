import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test, vi } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';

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
  for (const selector of ['ul', 'ol', 'blockquote', 'th', 'td', 'h1']) {
    const element = container.querySelector(selector);
    assert.ok(element, selector);
    assert.equal(element.getAttribute('dir'), 'auto', selector);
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
