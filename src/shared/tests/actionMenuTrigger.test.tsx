import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import { test } from 'vitest';

import { ActionMenu } from '@/shared/ui/ActionMenu';

test('clicking the open trigger keeps focus until the menu closes', () => {
  render(<ActionMenu label="Model" items={[{ key: 'default', label: 'Default', onSelect: () => {} }]} portal />);
  const trigger = screen.getByRole('button', { name: 'Model' });
  fireEvent.click(trigger);
  const item = screen.getByRole('menuitem', { name: 'Default' });
  assert.equal(document.activeElement, item);
  // Browsers can blur with a null relatedTarget when the trigger takes focus.
  if (fireEvent.mouseDown(trigger)) fireEvent.blur(item, { relatedTarget: null });
  fireEvent.click(trigger);
  assert.equal(screen.queryByRole('menu'), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  // Keyboard users must land back on the trigger, ready to reopen it.
  assert.equal(document.activeElement, trigger);
});
