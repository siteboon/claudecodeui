import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useChatFontFamily } from '@/modules/chat/hooks/useChatFontFamily';
import { writeChatFontFamily } from '@/shared/chatFont';
import { resetUserPreferences } from '@/shared/userSettings';

const appliedFont = () => document.documentElement.style.getPropertyValue('--chat-font-family');

afterEach(() => {
  resetUserPreferences();
  document.documentElement.style.removeProperty('--chat-font-family');
});

describe('the chat font while a chat is open', () => {
  it('uses the stored font from the first render', () => {
    writeChatFontFamily('Microsoft YaHei');

    renderHook(() => useChatFontFamily());

    expect(appliedFont()).toBe('"Microsoft YaHei"');
  });

  it('follows a change made in Settings, and a return to the default', () => {
    renderHook(() => useChatFontFamily());
    expect(appliedFont()).toBe('');

    act(() => writeChatFontFamily('Inter, sans-serif'));
    expect(appliedFont()).toBe('"Inter", sans-serif');

    act(() => writeChatFontFamily(''));
    expect(appliedFont()).toBe('');
  });

  it('stops following once the chat is closed', () => {
    const { unmount } = renderHook(() => useChatFontFamily());
    unmount();

    act(() => writeChatFontFamily('Inter'));

    expect(appliedFont()).toBe('');
  });
});
