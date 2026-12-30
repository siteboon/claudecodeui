import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import { recordRepositoryOpened, StarPromptRow } from '@/modules/star-prompt';
import type { ServerEvent } from '@/shared/types';

const server = vi.hoisted(() => ({
  claim: vi.fn(),
  star: vi.fn(),
  repositoryOpened: vi.fn(),
}));
vi.mock('@/shared/api', () => ({ api: { starPrompt: server } }));

const answer = (data: unknown) => ({ ok: true, json: async () => ({ success: true, data }) });
const MESSAGE = 'Enjoying CloudCLI? A star on GitHub helps others find it.';

const listeners = new Set<(event: ServerEvent) => void>();
const subscribe = (listener: (event: ServerEvent) => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
/** Delivers one websocket frame and lets the requests it causes settle. */
const receive = (event: ServerEvent) => act(async () => {
  for (const listener of [...listeners]) listener(event);
});
const finishReply = () => receive({ kind: 'complete', sessionId: 'viewed', success: true });

const row = (props: Partial<Parameters<typeof StarPromptRow>[0]> = {}) => (
  <StarPromptRow sessionId="viewed" isBusy={false} subscribe={subscribe} onShown={() => {}} {...props} />
);

beforeEach(() => {
  listeners.clear();
  server.claim.mockReset().mockResolvedValue(answer({ prompt: { mode: 'gh', account: 'octocat' } }));
  server.star.mockReset().mockResolvedValue(answer({ starred: true }));
  server.repositoryOpened.mockReset().mockResolvedValue(answer({ recorded: true }));
});

test('only a good reply in the viewed session asks the server for the prompt', async () => {
  render(row());
  await receive({ kind: 'text', sessionId: 'viewed' });
  await receive({ kind: 'complete', sessionId: 'another', success: true });
  await receive({ kind: 'complete', sessionId: 'viewed', success: false });
  await receive({ kind: 'complete', sessionId: 'viewed', aborted: true });
  expect(server.claim).not.toHaveBeenCalled();

  await finishReply();
  expect(server.claim).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status').textContent).toBe(MESSAGE);

  // The next reply must not use up another ask while this one is still open.
  await finishReply();
  expect(server.claim).toHaveBeenCalledTimes(1);
});

test('nothing is shown while the prompt is not due', async () => {
  server.claim.mockResolvedValue(answer({ prompt: null }));
  const { container } = render(row());
  await finishReply();
  expect(server.claim).toHaveBeenCalledTimes(1);
  expect(container.innerHTML).toBe('');
});

test('one click stars as the named account, says thanks and closes by itself', async () => {
  vi.useFakeTimers();
  try {
    const { container } = render(row());
    await finishReply();
    expect(server.star).not.toHaveBeenCalled();

    let respond: (value: unknown) => void = () => {};
    server.star.mockReturnValue(new Promise((resolve) => { respond = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Star as @octocat' }));
    expect((screen.getByRole('button', { name: 'Starring…' }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => { respond(answer({ starred: true })); });
    expect(screen.getByText('Thanks for the star!')).toBeTruthy();
    expect(server.star).toHaveBeenCalledTimes(1);

    act(() => { vi.runAllTimers(); });
    expect(container.innerHTML).toBe('');
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  ['GitHub refuses', () => server.star.mockResolvedValue(answer({ starred: false }))],
  ['the server cannot be reached', () => server.star.mockRejectedValue(new Error('offline'))],
])('when %s, the row offers the repository instead', async (_name, breakStar) => {
  breakStar();
  render(row());
  await finishReply();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Star as @octocat' })); });
  expect(screen.getByRole('status').textContent).toContain("That didn't go through");
  expect(screen.getByRole('link', { name: 'Open GitHub' }).getAttribute('href'))
    .toBe('https://github.com/siteboon/claudecodeui');
});

test('without a GitHub login the row links to the repository, and following it ends the prompt', async () => {
  server.claim.mockResolvedValue(answer({ prompt: { mode: 'web' } }));
  const { container } = render(row());
  await finishReply();
  expect(screen.queryByRole('button', { name: /Star as/ })).toBeNull();

  fireEvent.click(screen.getByRole('link', { name: 'Open GitHub' }));
  expect(server.repositoryOpened).toHaveBeenCalledTimes(1);
  expect(container.innerHTML).toBe('');
});

test('closing the row sends nothing, and opening the repository elsewhere closes it too', async () => {
  const { container } = render(row());
  await finishReply();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(container.innerHTML).toBe('');
  expect(server.star).not.toHaveBeenCalled();
  expect(server.repositoryOpened).not.toHaveBeenCalled();

  await finishReply();
  expect(container.innerHTML).not.toBe('');
  // What the sidebar's star badge and the About tab call.
  act(() => recordRepositoryOpened());
  expect(container.innerHTML).toBe('');
});

test('the row steps aside while an agent works and reports each time it takes up space', async () => {
  const onShown = vi.fn();
  const { container, rerender } = render(row({ onShown }));
  expect(onShown).not.toHaveBeenCalled();
  await finishReply();
  expect(onShown).toHaveBeenCalledTimes(1);

  // A callback that changes as the user scrolls must not pull them back down.
  const nextOnShown = vi.fn();
  rerender(row({ onShown: nextOnShown }));
  expect(nextOnShown).not.toHaveBeenCalled();

  rerender(row({ onShown: nextOnShown, isBusy: true }));
  expect(container.innerHTML).toBe('');
  rerender(row({ onShown: nextOnShown }));
  expect(screen.getByRole('status').textContent).toBe(MESSAGE);
  expect(nextOnShown).toHaveBeenCalledTimes(1);
});
