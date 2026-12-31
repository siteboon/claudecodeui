import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { StarPromptRow } from '@/modules/star-prompt';
import type { ServerEvent } from '@/shared/types';

const server = vi.hoisted(() => ({ claim: vi.fn(), star: vi.fn(), repositoryOpened: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { starPrompt: server } }));
vi.mock('@/shared/utils', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  IS_PLATFORM: true,
}));

const answer = (data: unknown) => ({ ok: true, json: async () => ({ success: true, data }) });

test('a hosted instance asks after a good reply, and following the link ends the prompt', async () => {
  server.claim.mockResolvedValue(answer({ prompt: { mode: 'web' } }));
  server.repositoryOpened.mockResolvedValue(answer({ recorded: true }));
  let deliver: (event: ServerEvent) => void = () => {};
  const subscribe = (listener: (event: ServerEvent) => void) => {
    deliver = listener;
    return () => {};
  };
  const { container } = render(
    <StarPromptRow sessionId="viewed" isBusy={false} subscribe={subscribe} onShown={() => {}} />,
  );

  await act(async () => { deliver({ kind: 'complete', sessionId: 'viewed', success: true }); });
  fireEvent.click(screen.getByRole('link', { name: 'Open GitHub' }));
  expect(server.repositoryOpened).toHaveBeenCalledTimes(1);
  expect(container.innerHTML).toBe('');
});
