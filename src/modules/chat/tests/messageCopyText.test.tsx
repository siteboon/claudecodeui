import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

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
});
