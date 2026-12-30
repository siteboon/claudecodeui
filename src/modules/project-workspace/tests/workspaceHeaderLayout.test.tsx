import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import '@/modules/i18n';
import type { Project, ProjectSession } from '@/shared/types';

/**
 * The header is one bar: it names the project the workspace is on, holds the
 * open sessions, and switches between the views. On desktop the session tabs
 * take the place of the old session title; on a phone the title stays and the
 * open sessions sit behind a button beside it.
 */

vi.mock('@/modules/plugins', () => ({
  usePlugins: () => ({ plugins: [] }),
  PluginIcon: () => null,
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ connectionStatus: 'connected' }),
}));

const { default: WorkspaceHeader } = await import('@/modules/project-workspace/WorkspaceHeader');

const project: Project = {
  projectId: 'project-1', path: '/repo', fullPath: '/repo', displayName: 'acme-web', isStarred: false,
  sessions: [], sessionMeta: { hasMore: false, total: 0 },
};
const session: ProjectSession = { id: 's1', summary: 'Fix login bug', __provider: 'claude', __projectId: 'project-1' };

const renderHeader = (isMobile: boolean) => render(
  <WorkspaceHeader
    activeTab="chat"
    setActiveTab={() => undefined}
    selectedProject={project}
    selectedSession={session}
    shouldShowTasksTab={false}
    shouldShowBrowserTab={false}
    isMobile={isMobile}
    onMenuClick={() => undefined}
    onRenameSession={async () => true}
    sessionNav={<div data-testid="session-nav" />}
  />,
);

describe('the workspace header', () => {
  it('on desktop names the project once, shows the session tabs in place of the title, then the views', () => {
    renderHeader(false);
    const header = screen.getByRole('banner');

    expect(within(header).getAllByText('acme-web')).toHaveLength(1);
    expect(within(header).getByTestId('session-nav')).toBeTruthy();
    expect(within(header).queryByRole('heading')).toBeNull();
    expect(within(header).queryByRole('button', { name: 'Open menu' })).toBeNull();

    const nav = within(header).getByTestId('session-nav');
    const views = within(header).getByRole('tablist', { name: 'Workspace views' });
    // The project comes first, then the sessions, then the views.
    expect(within(header).getByText('acme-web').compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nav.compareDocumentPosition(views) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('on a phone keeps the session title and the project under it, with the open sessions beside them', () => {
    renderHeader(true);
    const header = screen.getByRole('banner');

    expect(within(header).getByRole('heading', { name: /Fix login bug/ })).toBeTruthy();
    expect(within(header).getAllByText('acme-web')).toHaveLength(1);
    expect(within(header).getByTestId('session-nav')).toBeTruthy();
    expect(within(header).getByRole('tablist', { name: 'Workspace views' })).toBeTruthy();
  });
});
