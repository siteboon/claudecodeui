import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';
import MessageCopyControl from '@/modules/chat/transcript/MessageCopyControl';

/**
 * A user's own message used to be copied through the markdown-to-text
 * conversion, which dropped "1." and "-" list markers and underscores inside
 * names: a numbered request pasted back lost its numbering.
 */

const copied = vi.fn(async (_text: string) => true);
vi.mock('@/shared/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/utils')>()),
  copyTextToClipboard: (text: string) => copied(text),
}));

afterEach(() => { copied.mockClear(); });

const copy = async (content: string, messageType: 'user' | 'assistant', format?: 'Copy as text') => {
  render(<MessageCopyControl content={content} messageType={messageType} />);
  if (format) {
    fireEvent.click(screen.getByRole('button', { name: 'Select copy format' }));
    fireEvent.click(screen.getByRole('button', { name: format }));
  }
  await act(async () => { fireEvent.click(screen.getAllByRole('button')[0]); });
  return copied.mock.calls.at(-1)?.[0];
};

describe('copying a message', () => {
  it('copies the reader\'s own message exactly as typed', async () => {
    const typed = '1. Проверь сборку\n2. Обнови my_config_file\n- и **это**';
    expect(await copy(typed, 'user')).toBe(typed);
  });

  it('keeps list numbers and names with underscores in an assistant\'s plain text copy', async () => {
    const text = await copy('1. First **step**\n2. Edit `my_config_file`\n- a bullet\n\nsnake_case_name stays', 'assistant', 'Copy as text');
    expect(text).toBe('1. First step\n2. Edit my_config_file\n• a bullet\n\nsnake_case_name stays');
  });

  it('takes nested and adjacent emphasis marks off, and leaves every other * and _', async () => {
    const cases: Array<[string, string]> = [
      ['_**bold**_ and **_both_**', 'bold and both'],
      ['**bold**_italic_ ***all***', 'bolditalic all'],
      ['**bold with *italic* inside**', 'bold with italic inside'],
      ['2*3*4 and 2 * 3, мой_файл_имя', '2*3*4 and 2 * 3, мой_файл_имя'],
      ['an unpaired **mark stays', 'an unpaired **mark stays'],
      ['run `__init__` with `**kwargs`', 'run __init__ with **kwargs'],
      ['1. *first\n2. second*', '1. *first\n2. second*'],
      ['*emphasis over\ntwo lines*', 'emphasis over\ntwo lines'],
      ['## **Title**\n> *quoted*', 'Title\nquoted'],
      ['x @@CODEBLOCK0@@ y', 'x @@CODEBLOCK0@@ y'],
      ['`code` then @@CODEBLOCK0@@', 'code then @@CODEBLOCK0@@'],
      ['Use a ` mark.\n```js\nconst x = 1;\n```\nThen another ` mark.', 'Use a ` mark.\nconst x = 1;\nThen another ` mark.'],
      ['``a `b` c`` and ``` ` ```', 'a `b` c and  ` '.trim()],
      ['5 < 6 and <b>bold</b><br/> stays', '5 < 6 and bold stays'],
      ['an unpaired `` run and `code`', 'an unpaired `` run and code'],
      ['one *a\n\nb* two', 'one *a\n\nb* two'],
    ];
    for (const [markdown, text] of cases) {
      expect(await copy(markdown, 'assistant', 'Copy as text')).toBe(text);
      cleanup();
    }
  });

  it('converts a long reply full of unpaired marks without stalling', async () => {
    const cases = [
      `${'**a '.repeat(20_000)}${'b_ '.repeat(20_000)}`.trim(),
      Array.from({ length: 700 }, (_, index) => '`'.repeat(index + 1)).join(' '),
    ];
    for (const text of cases) {
      const started = performance.now();
      expect(await copy(text, 'assistant', 'Copy as text')).toBe(text);
      expect(performance.now() - started).toBeLessThan(1_000);
      cleanup();
    }
    const started = performance.now();
    expect(await copy(`${'\n'.repeat(60_000)}x`, 'assistant', 'Copy as text')).toBe('x');
    expect(performance.now() - started).toBeLessThan(1_000);
  }, 60_000);
});
