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

  it('shows the Codex panel the same way', () => {
    render(<AccountContent agent="codex" authStatus={bedrockStatus} onLogin={() => {}} />);

    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Amazon Bedrock, AWS profile example-profile')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /login/i })).toBeNull();
  });

  it('keeps the login row for a subscription login', () => {
    renderClaudeAccount({ ...bedrockStatus, email: 'someone@example.com', method: 'credentials_file' });

    expect(screen.getByText('Logged in as someone@example.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: /login/i })).toBeTruthy();
  });
});
