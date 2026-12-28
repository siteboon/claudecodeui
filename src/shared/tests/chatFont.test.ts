import { afterEach, describe, expect, it } from 'vitest';

import { applyChatFontFamily, readChatFontFamily, toChatFontFamilyCss, writeChatFontFamily } from '@/shared/chatFont';
import { resetUserPreferences } from '@/shared/userSettings';

const appliedFont = () => document.documentElement.style.getPropertyValue('--chat-font-family');

afterEach(() => {
  resetUserPreferences();
  document.documentElement.style.removeProperty('--chat-font-family');
});

describe('turning the typed chat font into CSS', () => {
  it('quotes a font name, so names with spaces and non-Latin names work', () => {
    expect(toChatFontFamilyCss('Microsoft YaHei')).toBe('"Microsoft YaHei"');
    expect(toChatFontFamilyCss('微软雅黑, PingFang SC')).toBe('"微软雅黑", "PingFang SC"');
  });

  it('leaves the generic families unquoted, since quoting would make them font names', () => {
    expect(toChatFontFamilyCss('"Noto Sans SC", system-ui, sans-serif'))
      .toBe('"Noto Sans SC", system-ui, sans-serif');
  });

  it('drops everything that is not part of a font name', () => {
    expect(toChatFontFamilyCss('Inter; } body { display: none')).toBe('"Inter body display: none"');
    expect(toChatFontFamilyCss(' , "" , ')).toBe('');
  });

  it('drops a backslash, which would escape the closing quote and swallow the fallbacks', () => {
    expect(toChatFontFamilyCss('Inter\\, serif')).toBe('"Inter", serif');
  });
});

describe('the stored chat font', () => {
  it('is empty until the user chooses one', () => {
    expect(readChatFontFamily()).toBe('');
  });

  it('is kept as typed and reaches the page as a list of font names', () => {
    writeChatFontFamily('Microsoft YaHei, sans-serif');
    applyChatFontFamily();

    expect(readChatFontFamily()).toBe('Microsoft YaHei, sans-serif');
    expect(appliedFont()).toBe('"Microsoft YaHei", sans-serif');
  });

  it('gives the default font back when the field is emptied', () => {
    writeChatFontFamily('Inter');
    applyChatFontFamily();
    writeChatFontFamily('');
    applyChatFontFamily();

    expect(appliedFont()).toBe('');
  });
});
