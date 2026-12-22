import fs from 'node:fs';
import path from 'node:path';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import AgentsSettingsTab from '@/modules/settings/tabs/agents-settings/AgentsSettingsTab';
import type { AgentProvider, ProviderAuthStatus } from '@/shared/types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/modules/settings/tabs/agents-settings/sections/AgentCategoryContentSection', () => ({
  default: ({ selectedAgent, selectedCategory }: { selectedAgent: string; selectedCategory: string }) => (
    <div data-testid="agent-content">{`${selectedAgent}:${selectedCategory}`}</div>
  ),
}));

const idleAuth: ProviderAuthStatus = {
  authenticated: true,
  email: 'user@example.com',
  method: 'oauth',
  error: null,
  loading: false,
};

const authByProvider: Record<AgentProvider, ProviderAuthStatus> = {
  claude: idleAuth,
  cursor: idleAuth,
  codex: idleAuth,
  opencode: idleAuth,
  antigravity: idleAuth,
};

describe('Antigravity settings tab and localization coverage', () => {
  it('omits the Permissions tab when Antigravity is selected', () => {
    render(
      <AgentsSettingsTab
        providerAuthStatus={authByProvider}
        onProviderLogin={() => {}}
        claudePermissions={{ skipPermissions: false, allowedTools: [], disallowedTools: [] }}
        onClaudePermissionsChange={() => {}}
        cursorPermissions={{ skipPermissions: false, allowedCommands: [], disallowedCommands: [] }}
        onCursorPermissionsChange={() => {}}
        codexPermissionMode="default"
        onCodexPermissionModeChange={() => {}}
        projects={[]}
      />,
    );

    // Claude exposes Permissions; switch to it first, then switch to Antigravity.
    fireEvent.click(screen.getByText('tabs.permissions'));
    expect(screen.getByTestId('agent-content').textContent).toBe('claude:permissions');

    fireEvent.click(screen.getByText('Antigravity'));
    expect(screen.queryByText('tabs.permissions')).toBeNull();
    expect(screen.getByTestId('agent-content').textContent).toBe('antigravity:account');
  });

  it('provides agents.cli.selfUpdating and providerSelection.readyPrompt.antigravity in every locale', () => {
    const localesDir = path.resolve(process.cwd(), 'src/modules/i18n/locales');
    const locales = fs.readdirSync(localesDir).sort();
    expect(locales.length).toBeGreaterThanOrEqual(15);

    for (const locale of locales) {
      const settings = JSON.parse(
        fs.readFileSync(path.join(localesDir, locale, 'settings.json'), 'utf8'),
      ) as { agents?: { cli?: { selfUpdating?: string } } };
      const chat = JSON.parse(
        fs.readFileSync(path.join(localesDir, locale, 'chat.json'), 'utf8'),
      ) as { providerSelection?: { readyPrompt?: { antigravity?: string } } };

      expect(settings.agents?.cli?.selfUpdating, `${locale}/settings.json agents.cli.selfUpdating`).toBeTruthy();
      expect(
        chat.providerSelection?.readyPrompt?.antigravity,
        `${locale}/chat.json providerSelection.readyPrompt.antigravity`,
      ).toContain('{{model}}');
    }
  });
});
