import assert from 'node:assert/strict';

import { render } from '@testing-library/react';
import { test, vi } from 'vitest';

const launchedCommands: (string | null | undefined)[] = [];

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: ({ command }: { command?: string | null }) => {
    launchedCommands.push(command);
    return null;
  },
}));

const { ProviderLoginModal } = await import('@/modules/provider-auth');

// `claude /login` starts a full session, which then showed up in the sidebar
// as a new conversation of whichever project the server runs from.
test('signing in to Claude does not launch a Claude session', () => {
  render(<ProviderLoginModal isOpen onClose={() => undefined} provider="claude" />);
  assert.deepEqual(launchedCommands, ['claude auth login']);
});
