import assert from 'node:assert/strict';

import { render, screen } from '@testing-library/react';
import { afterEach, test } from 'vitest';

import { i18n } from '@/modules/i18n';
import { Reasoning, ReasoningTrigger } from '@/modules/chat/transcript/Reasoning';

/** The "Thought for …" line under a reasoning block follows the UI language. */

afterEach(async () => { await i18n.changeLanguage('en'); });

const renderTrigger = (duration?: number) => render(
  <Reasoning isStreaming={false} duration={duration}>
    <ReasoningTrigger />
  </Reasoning>,
);

test('a finished reasoning block says how long it thought, in Russian', async () => {
  await i18n.changeLanguage('ru');
  renderTrigger();
  assert.ok(screen.getByText('Думал несколько секунд'));
});

test('the seconds are declined', async () => {
  await i18n.changeLanguage('ru');
  renderTrigger(3);
  assert.ok(screen.getByText('Думал 3 секунды'));
});
