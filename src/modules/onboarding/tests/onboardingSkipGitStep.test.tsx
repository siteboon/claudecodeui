import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import '@/modules/i18n';

// The git step writes `git config --global`; skipping it must not touch it.
const { updateGitConfig, providerAuth } = vi.hoisted(() => ({
  updateGitConfig: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })),
  // Stable references: Onboarding refreshes the statuses from an effect.
  providerAuth: {
    // The agents step renders a card for every provider it knows about.
    providerAuthStatus: new Proxy({}, {
      get: () => ({ authenticated: false, email: null, method: null, loading: false, error: null }),
    }),
    checkProviderAuthStatus: async () => {},
    refreshProviderAuthStatuses: async () => {},
  },
}));

vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: {
    user: {
      // An identity that is already set the way its owner wants it: a name
      // and deliberately no email, which the step could not save as is.
      gitConfig: async () => new Response(JSON.stringify({ success: true, gitName: 'ci-bot' }), { status: 200 }),
      updateGitConfig,
    },
  },
}));

vi.mock('@/modules/provider-auth', () => ({
  ProviderLoginModal: () => null,
  useProviderAuthStatus: () => providerAuth,
}));

const { Onboarding } = await import('@/modules/onboarding');

describe('Onboarding git step can be skipped', () => {
  it('moves on to the agents step without writing the git identity', async () => {
    render(<Onboarding />);

    // Without an email the step cannot be saved, so Next stays disabled.
    expect(await screen.findByDisplayValue('ci-bot')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Next/ })).toHaveProperty('disabled', true);

    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));

    expect(await screen.findByText('Connect Your AI Agents')).toBeTruthy();
    expect(updateGitConfig).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Skip' })).toBeNull();
  });

  it('no longer marks the git step as required', () => {
    render(<Onboarding />);

    expect(screen.queryByText('Required')).toBeNull();
  });
});
