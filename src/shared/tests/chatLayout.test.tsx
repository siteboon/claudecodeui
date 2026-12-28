import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test } from 'vitest';

import { i18n } from '@/modules/i18n';
import ChatLayoutSettingsRows from '@/modules/settings/tabs/ChatLayoutSettingsRows';
import {
  applyChatLayout,
  readChatLineHeight,
  readChatSidePadding,
  writeChatLineHeight,
  writeChatSidePadding,
} from '@/shared/chatLayout';

/** The line spacing of chat text and the side padding on phones, chosen next to the message font. */

const root = () => document.documentElement;

beforeEach(() => {
  writeChatSidePadding(null);
  writeChatLineHeight(null);
  applyChatLayout();
});

afterEach(async () => { await i18n.changeLanguage('en'); });

test('the stock layout sets nothing', () => {
  assert.equal(root().style.getPropertyValue('--chat-side-padding'), '');
  assert.equal(root().hasAttribute('data-chat-side-padding'), false);
});

test('a side padding replaces the stock one, zero included, and is kept in range', () => {
  writeChatSidePadding(0);
  applyChatLayout();
  assert.equal(root().style.getPropertyValue('--chat-side-padding'), '0px');
  assert.equal(root().hasAttribute('data-chat-side-padding'), true);

  writeChatSidePadding(99);
  assert.equal(readChatSidePadding(), 32);
});

test('the sliders show pixels in Russian, store a change and reset to the stock layout', async () => {
  await i18n.changeLanguage('ru');
  render(<ChatLayoutSettingsRows />);
  const padding = screen.getByLabelText('Боковые отступы на телефоне') as HTMLInputElement;
  assert.equal(padding.value, '20');
  assert.ok(screen.getAllByText('20 px').length > 0);

  fireEvent.change(padding, { target: { value: '4' } });
  assert.equal(readChatSidePadding(), 4);
  assert.ok(screen.getByText('4 px'));

  fireEvent.click(screen.getAllByRole('button', { name: 'Сбросить' })[1]);
  assert.equal(readChatSidePadding(), null);
});

test('line spacing reaches the page, is kept in range, and its slider reads in the reader\'s language', async () => {
  writeChatLineHeight(1.3);
  applyChatLayout();
  assert.equal(root().style.getPropertyValue('--chat-line-height'), '1.3');
  writeChatLineHeight(3);
  assert.equal(readChatLineHeight(), 1.8);

  writeChatLineHeight(null);
  applyChatLayout();
  assert.equal(root().style.getPropertyValue('--chat-line-height'), '');

  await i18n.changeLanguage('ru');
  render(<ChatLayoutSettingsRows />);
  const slider = screen.getByLabelText('Межстрочный интервал') as HTMLInputElement;
  assert.equal(slider.value, '1.71');
  // A browser rounds the thumb to the step, so the stock value has to be on one.
  const steps = (Number(slider.value) - Number(slider.min)) / Number(slider.step);
  assert.ok(Math.abs(steps - Math.round(steps)) < 1e-6, `${steps} steps`);
  fireEvent.change(slider, { target: { value: '1.35' } });
  assert.equal(readChatLineHeight(), 1.35);
  assert.ok(screen.getByText('1,35'));
});
