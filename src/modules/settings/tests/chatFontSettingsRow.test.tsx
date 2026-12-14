import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import '@/modules/i18n';
import ChatFontSettingsRow from '@/modules/settings/tabs/ChatFontSettingsRow';
import { readChatFontFamily, writeChatFontFamily } from '@/shared/chatFont';
import { resetUserPreferences } from '@/shared/userSettings';

const fontField = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Message font' });

afterEach(() => {
  resetUserPreferences();
});

describe('the message font setting', () => {
  it('starts empty, which means the default font', () => {
    render(<ChatFontSettingsRow />);

    expect(fontField().value).toBe('');
  });

  it('shows the font chosen earlier', () => {
    writeChatFontFamily('Microsoft YaHei');

    render(<ChatFontSettingsRow />);

    expect(fontField().value).toBe('Microsoft YaHei');
  });

  it('stores what is typed, unchanged, so the field does not rewrite itself', () => {
    render(<ChatFontSettingsRow />);

    fireEvent.change(fontField(), { target: { value: 'Microsoft YaHei, ' } });

    expect(fontField().value).toBe('Microsoft YaHei, ');
    expect(readChatFontFamily()).toBe('Microsoft YaHei, ');
  });
});
