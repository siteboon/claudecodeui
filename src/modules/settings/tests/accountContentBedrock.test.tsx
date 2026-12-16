import { describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';

import '@/modules/i18n';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import type { ProviderAuthStatus } from '@/shared/types';

// Claude Code and Codex on Amazon Bedrock authenticate with AWS. The account
// panel shows the server's Bedrock label as its status line and offers no login.

// The panel's CLI version row asks the server for the CLI status. That request
// never answers here.
vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    api: { providers: { cliStatus: () => new Promise<Response>(() => {}) } },
  };
});

const bedrockStatus: ProviderAuthStatus = {
  authenticated: true,
  email: 'Amazon Bedrock, AWS profile example-profile',
  method: 'bedrock',
  error: null,
  loading: false,
};

const renderClaudeAccount = (authStatus: ProviderAuthStatus) =>
  render(<AccountContent agent="claude" authStatus={authStatus} onLogin={() => {}} />);

describe('AccountContent on Amazon Bedrock', () => {
  it('shows Connected with the Bedrock label as the status line', () => {
    renderClaudeAccount(bedrockStatus);

    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Amazon Bedrock, AWS profile example-profile')).toBeTruthy();
    expect(screen.queryByText(/Logged in as/)).toBeNull();
  });

  it('offers no login', () => {
    renderClaudeAccount(bedrockStatus);

    expect(screen.queryByRole('button', { name: /login/i })).toBeNull();
  });

  it('shows Codex Bedrock as configured with unverified AWS access', () => {
    const status = { ...bedrockStatus, authenticated: false, configurationStatus: 'configured' as const };
    render(<AccountContent agent="codex" authStatus={status} onLogin={() => {}} />);

    expect(screen.getByText('Configured')).toBeTruthy();
    expect(screen.getByText('Amazon Bedrock, AWS profile example-profile (AWS access unverified)')).toBeTruthy();
    expect(screen.queryByText(/^(dis)?connected$/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /login/i })).toBeNull();
  });

  it('holds Codex login while loading and reports the error if the provider lookup fails', () => {
    const pending = { authenticated: false, email: null, method: null, error: null, loading: true };
    const { rerender } = render(<AccountContent agent="codex" authStatus={pending} onLogin={() => {}} />);
    expect(screen.queryByRole('button', { name: /login/i })).toBeNull();

    const failed = { ...pending, loading: false, configurationStatus: 'unknown' as const, error: 'Could not locate system config' };
    rerender(<AccountContent agent="codex" authStatus={failed} onLogin={() => {}} />);
    expect(screen.getByText('Unknown')).toBeTruthy();
    expect(screen.getByText(/Could not locate system config/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /login/i })).toBeNull();

    rerender(<AccountContent agent="codex" authStatus={{ ...pending, loading: false }} onLogin={() => {}} />);
    expect(screen.getByText('Disconnected')).toBeTruthy();
    expect(screen.getByRole('button', { name: /login/i })).toBeTruthy();
  });

  it('keeps the login row for a subscription login', () => {
    renderClaudeAccount({ ...bedrockStatus, email: 'someone@example.com', method: 'credentials_file' });

    expect(screen.getByText('Logged in as someone@example.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: /login/i })).toBeTruthy();
  });
});
