import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { test, vi } from 'vitest';

import SessionTabButton from '@/modules/sidebar/SessionTabButton';
import { SessionTabsContext } from '@/shared/context/SessionTabsContext';
import type { SessionTabsContextValue } from '@/shared/types';

test('the sidebar button opens a session as a tab and shows when it already has one', () => {
  const toggleSessionTab = vi.fn();
  const value: SessionTabsContextValue = {
    tabs: [],
    permanentSessionIds: new Set(['has-tab']),
    pinTab: vi.fn(),
    toggleSessionTab,
    closeTab: vi.fn(() => null),
    closeTabs: vi.fn(() => null),
    moveTab: vi.fn(),
    setTabTitle: vi.fn(),
  };
  const t = ((key: string, fallback?: string) => fallback ?? key) as unknown as TFunction;
  render(
    <SessionTabsContext.Provider value={value}>
      <SessionTabButton sessionId="free" sessionName="Free chat" projectId="p1" t={t} />
      <SessionTabButton sessionId="has-tab" sessionName="Tabbed chat" projectId="p1" t={t} />
      <SessionTabButton sessionId="orphan" sessionName="No project" projectId={null} t={t} />
    </SessionTabsContext.Provider>,
  );

  const open = screen.getByRole('button', { name: 'Open as tab: Free chat' });
  const close = screen.getByRole('button', { name: 'Release tab: Tabbed chat' });
  assert.equal(open.getAttribute('aria-pressed'), 'false');
  assert.equal(close.getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByRole('button', { name: /No project/ }), null);

  fireEvent.click(open);
  assert.deepEqual(toggleSessionTab.mock.calls, [['free', 'p1', 'Free chat']]);
});
