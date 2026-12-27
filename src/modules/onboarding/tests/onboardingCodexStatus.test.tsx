import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import { Onboarding } from '@/modules/onboarding';

const { authStatus } = vi.hoisted(() => ({ authStatus: vi.fn() }));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  api: {
    user: {
      gitConfig: async () => Response.json({ gitName: 'Test', gitEmail: 'test@example.com' }),
      updateGitConfig: async () => Response.json({ success: true }),
    },
    providers: { authStatus },
  },
}));
vi.mock('@/modules/standalone-shell', () => ({ StandaloneShell: () => null }));

async function openAgentStep(codex: Response) {
  authStatus.mockImplementation(async (provider: string) => provider === 'codex'
    ? codex.clone()
    : Response.json({ success: true, data: { authenticated: false } }));
  render(<Onboarding />);
  await screen.findByDisplayValue('test@example.com');
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  return within(await screen.findByRole('group', { name: 'OpenAI Codex' }));
}

describe('Codex provider status in onboarding', () => {
  it('shows the Bedrock configuration and leaves login available to the other three providers', async () => {
    const codex = await openAgentStep(Response.json({
      success: true,
      data: {
        authenticated: false,
        configurationStatus: 'configured',
        email: 'Amazon Bedrock, AWS profile test',
        method: 'bedrock',
      },
    }));
    expect(await codex.findByText('Configured')).toBeTruthy();
    expect(codex.getByText('Amazon Bedrock, AWS profile test (AWS access unverified)')).toBeTruthy();
    expect(codex.queryByRole('button', { name: 'Login' })).toBeNull();
    expect(codex.getByText('OpenAI Codex').querySelector('svg')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Login' })).toHaveLength(3);
  });

  it('shows a config lookup error and withholds Codex login until the provider is known', async () => {
    const codex = await openAgentStep(Response.json({
      success: true,
      data: { authenticated: false, configurationStatus: 'unknown', error: 'Could not locate system config' },
    }));
    expect(await codex.findByText('Could not locate system config')).toBeTruthy();
    expect(codex.queryByRole('button', { name: 'Login' })).toBeNull();
  });

  it('retries only Codex after HTTP 503 and shows the recovered Bedrock configuration', async () => {
    const codex = await openAgentStep(new Response(null, { status: 503 }));
    expect(await codex.findByText('Failed to check authentication status')).toBeTruthy();
    expect(codex.queryByRole('button', { name: 'Login' })).toBeNull();

    let finish!: (response: Response) => void;
    authStatus.mockClear().mockImplementationOnce(() => new Promise<Response>((resolve) => { finish = resolve; }));
    const retry = codex.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    expect(retry).toHaveProperty('disabled', true);
    expect(codex.queryByRole('button', { name: 'Login' })).toBeNull();
    fireEvent.click(retry);
    expect(authStatus.mock.calls).toEqual([['codex']]);

    await act(async () => finish(Response.json({
      success: true,
      data: { authenticated: false, configurationStatus: 'configured', email: 'Amazon Bedrock', method: 'bedrock' },
    })));
    expect(codex.getByText('Configured')).toBeTruthy();
    expect(codex.getByText('Amazon Bedrock (AWS access unverified)')).toBeTruthy();
    expect(codex.queryByRole('button')).toBeNull();
  });
});
