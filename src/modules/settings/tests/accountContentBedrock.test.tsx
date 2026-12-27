import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

import '@/modules/i18n';
import { Settings } from '@/modules/settings';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import { api } from '@/shared/api';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ProviderAuthStatus } from '@/shared/types';

// Claude Code and Codex on Amazon Bedrock authenticate with AWS. The account
// panel shows the server's Bedrock label as its status line and offers no login.

// The panel's CLI version row asks the server for the CLI status. That request
// never answers here.
beforeEach(() => {
  vi.spyOn(api.providers, 'cliStatus').mockImplementation(() => new Promise<Response>(() => {}));
});
vi.mock('@/modules/shell', () => ({ Shell: () => null }));

const bedrockStatus: ProviderAuthStatus = {
  authenticated: true,
  email: 'Amazon Bedrock, AWS profile example-profile',
  method: 'bedrock',
  error: null,
  loading: false,
};

const renderClaudeAccount = (authStatus: ProviderAuthStatus) =>
  render(<AccountContent agent="claude" authStatus={authStatus} onLogin={vi.fn()} onRetry={vi.fn()} />);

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
    render(<AccountContent agent="codex" authStatus={status} onLogin={vi.fn()} onRetry={vi.fn()} />);

    const announcement = screen.getByText('Configured').closest<HTMLElement>('[role="status"]')!;
    expect(within(announcement).getByText('Amazon Bedrock, AWS profile example-profile (AWS access unverified)')).toBeTruthy();
    expect(screen.queryByText(/^(dis)?connected$/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /login/i })).toBeNull();
  });

  it('retries only Codex after HTTP 503 and restores ordinary sign-in when its configuration is known', async () => {
    const authStatus = vi.spyOn(api.providers, 'authStatus').mockImplementation(async (provider) => (
      provider === 'codex' ? new Response(null, { status: 503 }) : Response.json({ success: true, data: {} })
    ));
    vi.spyOn(api.settings, 'notificationPreferences').mockResolvedValue(Response.json({}));
    render(
      <ThemeProvider>
        <UiPreferencesProvider>
          <Settings isOpen initialTab="appearance" onClose={vi.fn()} />
        </UiPreferencesProvider>
      </ThemeProvider>,
    );
    const settings = within(await screen.findByRole('dialog', { name: 'Settings' }));
    const sidebar = within(settings.getByRole('navigation'));
    fireEvent.click(sidebar.getByRole('button', { name: 'Agents' }));
    const panel = within(settings.getByRole('main'));
    fireEvent.click(panel.getByRole('button', { name: /^Codex\b/ }));
    expect(panel.getByRole('tab', { name: 'Account', selected: true })).toBeTruthy();
    expect(panel.queryByRole('button', { name: 'Login' })).toBeNull();

    const retry = await panel.findByRole('button', { name: 'Retry' });
    const announcement = panel.getByText('Unknown').closest<HTMLElement>('[role="status"]')!;
    expect(within(announcement).getByText(/Failed to check authentication status/)).toBeTruthy();
    expect(announcement.contains(retry)).toBe(false);
    expect(panel.queryByRole('button', { name: 'Login' })).toBeNull();

    let finish!: (response: Response) => void;
    authStatus.mockClear().mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    fireEvent.click(retry);
    expect(retry).toHaveProperty('disabled', true);
    expect(panel.queryByRole('button', { name: 'Login' })).toBeNull();
    fireEvent.click(retry);
    expect(authStatus.mock.calls).toEqual([['codex']]);

    await act(async () => finish(Response.json({ success: true, data: { authenticated: false } })));
    expect(within(announcement).getByText('Disconnected')).toBeTruthy();
    expect(panel.queryByRole('button', { name: 'Retry' })).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: 'Login' }));
    expect(screen.getByRole('heading', { name: 'Codex CLI Login' })).toBeTruthy();
  });

  it('keeps the login row for a subscription login', () => {
    renderClaudeAccount({ ...bedrockStatus, email: 'someone@example.com', method: 'credentials_file' });

    expect(screen.getByText('Logged in as someone@example.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: /login/i })).toBeTruthy();
  });
});
