import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { ScheduledMessageList } from '@/modules/chat/composer/ScheduledMessageList';
import type { ScheduledMessage } from '@/shared/types';

const message = (options: Record<string, unknown>): ScheduledMessage => ({
  id: 'm1',
  sessionId: 's1',
  content: 'the text sent to Claude',
  options,
  scheduledFor: '2026-12-26T14:01:00.000Z',
  status: 'pending',
  failureReason: null,
  createdAt: '2026-12-26T11:00:00.000Z',
});

afterEach(cleanup);

it('shows work paused at the usage limit as a pause with its time, and can call it off', () => {
  const onCancel = vi.fn();
  render(<ScheduledMessageList scheduledMessages={[message({ usageLimitPause: { attempt: 1 } })]} onCancel={onCancel} />);

  expect(screen.getByText('Paused before the 5-hour limit')).toBeTruthy();
  expect(screen.getByText(/Continues automatically at .*2026/)).toBeTruthy();
  expect(screen.queryByText('the text sent to Claude')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Do not continue automatically' }));
  expect(onCancel).toHaveBeenCalledWith('m1');
});

it('shows any other scheduled message as before', () => {
  render(<ScheduledMessageList scheduledMessages={[message({})]} onCancel={vi.fn()} />);
  expect(screen.getByText('the text sent to Claude')).toBeTruthy();
  expect(screen.getByText(/^Scheduled for/)).toBeTruthy();
});
