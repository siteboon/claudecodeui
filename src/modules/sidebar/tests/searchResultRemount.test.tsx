import { fireEvent, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, test, vi } from 'vitest';

import Sidebar from '@/modules/sidebar/Sidebar';
import { UiPreferencesProvider } from '@/shared/context/UiPreferencesContext';
import type { ProjectSession } from '@/shared/types';

vi.mock('@/modules/sidebar/hooks/useSidebarController', () => ({
  useSidebarController: ({ onSessionSelect }: { onSessionSelect: (session: ProjectSession) => void }) => ({
    handleSessionClick: onSessionSelect,
  }),
}));
vi.mock('@/modules/sidebar/SidebarContent', () => ({
  default: ({ onConversationResultClick }: {
    onConversationResultClick: (projectId: null, id: string, provider: string, timestamp: string, snippet: string) => void;
  }) => <button onClick={() => onConversationResultClick(null, 'session', 'codex', '2026-12-06', 'the result')}>Select hit</button>,
}));
vi.mock('@/modules/sidebar/SidebarModals', () => ({ default: () => null }));
vi.mock('@/modules/sidebar/SessionPinsProvider', () => ({
  SessionPinsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/modules/task-master', () => ({
  useTaskMaster: () => ({}),
  useTasksSettings: () => ({}),
}));
vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set(),
  useBackgroundSessionIdSet: () => new Set(),
}));
vi.mock('@/shared/hooks/useVersionCheck', () => ({ useVersionCheck: () => ({}) }));

test('selecting the same hit after the sidebar remounts creates a new search request', () => {
  const onSessionSelect = vi.fn<(session: ProjectSession) => void>();
  const noop = () => undefined;
  const mount = (isMobile: boolean) => render(
    <UiPreferencesProvider>
      <Sidebar projects={[]} selectedProject={null} selectedSession={null} attentionSessionIds={new Set()}
        onProjectSelect={noop} onSessionSelect={onSessionSelect} onNewSession={noop} isLoading={false}
        loadingProgress={null} onRefresh={noop} onShowSettings={noop} showSettings={false}
        settingsInitialTab="general" onCloseSettings={noop} isMobile={isMobile} />
    </UiPreferencesProvider>,
  );
  const desktop = mount(false);
  fireEvent.click(desktop.getByRole('button', { name: 'Select hit' }));
  desktop.unmount();
  const mobile = mount(true);
  fireEvent.click(mobile.getByRole('button', { name: 'Select hit' }));

  const [[first], [second]] = onSessionSelect.mock.calls;
  expect(second.__searchTargetSnippet).toBe(first.__searchTargetSnippet);
  expect(second.__searchTargetId).not.toBe(first.__searchTargetId);
});
