import assert from 'node:assert/strict';

import { render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

/**
 * PluginsProvider is mounted above the login gate. It used to fetch on mount
 * regardless of auth, so every logged-out load drew a 401 that the client
 * reported as "Your session expired", and a fresh login was left with an empty
 * plugin list until a reload.
 */

const list = vi.fn(async () => ({ ok: true, json: async () => ({ plugins: [] }) }));

vi.mock('@/shared/api', () => ({
  api: { plugins: { list } },
}));

// Swapped between renders; each value is a stable object so `user` keeps its
// identity across re-renders of the same auth state.
const LOGGED_OUT = { user: null, token: null, isLoading: false };
const LOGGED_IN = { user: { id: 1, username: 'u' }, token: 'token', isLoading: false };
let auth: typeof LOGGED_OUT | typeof LOGGED_IN = LOGGED_OUT;

vi.mock('@/modules/auth', () => ({
  useAuth: () => auth,
}));

const { PluginsProvider } = await import('@/modules/plugins/context/PluginsContext');

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

beforeEach(() => {
  list.mockClear();
  auth = LOGGED_OUT;
});

test('does not fetch plugins while nobody is signed in, then fetches on login', async () => {
  const { rerender } = render(<PluginsProvider>{null}</PluginsProvider>);
  await settle();
  assert.equal(list.mock.calls.length, 0);

  auth = LOGGED_IN;
  rerender(<PluginsProvider>{null}</PluginsProvider>);
  await waitFor(() => assert.equal(list.mock.calls.length, 1));
});
