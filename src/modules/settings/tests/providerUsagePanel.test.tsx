import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import '@/modules/i18n';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import ProviderUsagePanel from '@/modules/settings/tabs/agents-settings/sections/content/ProviderUsagePanel';
import type { ProviderAuthStatus, ProviderUsage } from '@/shared/types';

const calls: Array<{ provider: string; days: number; refresh?: boolean }> = [];
let answer: ProviderUsage;
let failWith: string | null = null;

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    api: {
      providers: {
        // The account view's CLI version row is not under test here; its request never answers.
        cliStatus: () => new Promise<Response>(() => {}),
        usage: async (provider: string, params: { days: number; tz: number; refresh?: boolean }) => {
          calls.push({ provider, days: params.days, refresh: params.refresh });
          if (failWith) {
            return new Response(JSON.stringify({ success: false, error: { message: failWith } }), { status: 500, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({ success: true, data: answer }), { headers: { 'Content-Type': 'application/json' } });
        },
      },
    },
  };
});

const tokens = { inputTokens: 10, outputTokens: 2000, cacheReadTokens: 5000, cacheCreationTokens: 100, requests: 4 };

const claudeUsage = (overrides: Partial<ProviderUsage> = {}): ProviderUsage => ({
  provider: 'claude',
  supported: true,
  plan: 'Pro',
  limits: {
    status: 'ok',
    windows: [
      { id: 'session', percent: 23, resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString(), windowMinutes: 300 },
      { id: 'weekly', percent: 91, resetsAt: null, windowMinutes: 10_080 },
    ],
    extra: null,
    message: null,
    fetchedAt: new Date().toISOString(),
  },
  stats: {
    days: 7,
    totals: { ...tokens, sessions: 2 },
    daily: Array.from({ length: 7 }, (_, index) => ({ date: `2026-12-0${index + 1}`, ...(index === 6 ? tokens : { ...tokens, requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }) })),
    models: [{ model: 'claude-opus-5-5', ...tokens }],
  },
  ...overrides,
});

afterEach(() => {
  calls.length = 0;
  failWith = null;
});

describe('ProviderUsagePanel', () => {
  it('shows the plan, each limit window and the local statistics', async () => {
    answer = claudeUsage();
    render(<ProviderUsagePanel agent="claude" />);

    expect(await screen.findByText('Pro')).toBeTruthy();
    expect(screen.getByText('Current session (5 hours)')).toBeTruthy();
    expect(screen.getByText('23% used')).toBeTruthy();
    expect(screen.getByText('Weekly (all models)')).toBeTruthy();
    expect(screen.getAllByRole('progressbar').map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['23', '91']);
    expect(screen.getByText('claude-opus-5-5')).toBeTruthy();
    expect(screen.getByTestId('provider-usage-daily').children).toHaveLength(7);
    expect(calls).toEqual([{ provider: 'claude', days: 7, refresh: false }]);
  });

  it('asks for a fresh read on refresh and for 30 days when that range is picked', async () => {
    answer = claudeUsage();
    render(<ProviderUsagePanel agent="claude" />);
    await screen.findByText('Pro');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ provider: 'claude', days: 7, refresh: true }));

    fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' }));
    await waitFor(() => expect(calls.at(-1)).toEqual({ provider: 'claude', days: 30, refresh: false }));
  });

  it('shows a failed refresh beside the data it keeps', async () => {
    answer = claudeUsage();
    render(<ProviderUsagePanel agent="claude" />);
    await screen.findByText('Pro');

    failWith = 'usage read failed';
    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }));
    expect(await screen.findByText(/usage read failed/)).toBeTruthy();
    expect(screen.getByText('Pro')).toBeTruthy();

    failWith = null;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh usage' }));
    await waitFor(() => expect(screen.queryByText(/usage read failed/)).toBeNull());
  });

  it('does not show the previous range\'s statistics under a newly picked range', async () => {
    answer = claudeUsage();
    render(<ProviderUsagePanel agent="claude" />);
    await screen.findByText('claude-opus-5-5');

    failWith = 'usage read failed';
    fireEvent.click(screen.getByRole('button', { name: 'Last 30 days' }));
    expect(await screen.findByText(/usage read failed/)).toBeTruthy();
    expect(screen.queryByTestId('provider-usage-daily')).toBeNull();
    // The limits stay on screen.
    expect(screen.getByText('23% used')).toBeTruthy();
  });

  it('explains why limits are missing for a Codex API-key login', async () => {
    answer = claudeUsage({
      provider: 'codex',
      plan: null,
      limits: { status: 'unavailable', windows: [], extra: null, message: 'no_chatgpt', fetchedAt: null },
    });
    render(<ProviderUsagePanel agent="codex" />);
    expect(await screen.findByText('Plan limits are only available when Codex is signed in with ChatGPT.')).toBeTruthy();
  });

  it('renders nothing for a provider without a usage source', async () => {
    answer = { provider: 'cursor', supported: false, plan: null, limits: null, stats: null };
    const { container } = render(<ProviderUsagePanel agent="cursor" />);
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });
});

describe('AccountContent usage panel', () => {
  const loginStatus = (accountId?: string, loading = false): ProviderAuthStatus => ({
    authenticated: true,
    email: 'Authenticated',
    method: 'credentials_file',
    ...(accountId ? { accountId } : {}),
    error: null,
    loading,
  });

  it('reads the usage again when another account signs in behind the same placeholder email', async () => {
    answer = claudeUsage();
    const { rerender } = render(<AccountContent agent="claude" authStatus={loginStatus('account-a')} onLogin={() => {}} />);
    await screen.findByText('Pro');
    expect(calls).toHaveLength(1);

    // A re-check of the same login keeps the panel and its data.
    rerender(<AccountContent agent="claude" authStatus={loginStatus('account-a')} onLogin={() => {}} />);
    expect(calls).toHaveLength(1);

    answer = claudeUsage({ plan: 'Max' });
    rerender(<AccountContent agent="claude" authStatus={loginStatus('account-b')} onLogin={() => {}} />);
    expect(await screen.findByText('Max')).toBeTruthy();
    expect(screen.queryByText('Pro')).toBeNull();
    expect(calls).toEqual([
      { provider: 'claude', days: 7, refresh: false },
      { provider: 'claude', days: 7, refresh: false },
    ]);
  });

  it('reads the usage again after a status check when the login reports no account id', async () => {
    answer = claudeUsage();
    const { rerender } = render(<AccountContent agent="claude" authStatus={loginStatus()} onLogin={() => {}} />);
    await screen.findByText('Pro');
    expect(calls).toHaveLength(1);

    // A re-login re-checks the status; with no account id the result may be another account.
    answer = claudeUsage({ plan: 'Max' });
    rerender(<AccountContent agent="claude" authStatus={loginStatus(undefined, true)} onLogin={() => {}} />);
    expect(screen.queryByText('Pro')).toBeNull();
    rerender(<AccountContent agent="claude" authStatus={loginStatus()} onLogin={() => {}} />);
    expect(await screen.findByText('Max')).toBeTruthy();
    expect(calls).toHaveLength(2);
  });
});
