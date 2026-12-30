import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { test } from 'vitest';

import type { Project, RecentConversationListItem } from '@/shared/types';
import SidebarNewConversation from '@/modules/sidebar/SidebarNewConversation';

/**
 * #1686: the Conversations tab listed chats and had no way to start one.
 */

const t = ((key: string, options?: string | { defaultValue?: string; project?: string }) => {
  const text = typeof options === 'string' ? options : options?.defaultValue ?? key;
  return typeof options === 'object' && options.project ? text.replace('{{project}}', options.project) : text;
}) as unknown as TFunction;

const project = (projectId: string, displayName: string): Project => ({ projectId, displayName, fullPath: `/home/dev/${displayName}` });
const conversation = (sessionId: string, projectId: string): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId,
  projectDisplayName: projectId,
  sessionTitle: sessionId,
  lastActivity: '2026-12-20T10:00:00.000Z',
});

const api = project('p-api', 'api');
const web = project('p-web', 'web');
const docs = project('p-docs', 'docs');

// The row's own button, told apart from the menu beside it by its tooltip.
const startButton = (projectName: string) => screen.getByTitle(`New Session in ${projectName}`);

const renderRow = (overrides: Partial<Parameters<typeof SidebarNewConversation>[0]> = {}) => {
  const started: string[] = [];
  render(
    <SidebarNewConversation
      projects={[api, web, docs]}
      selectedProject={null}
      recentConversations={[]}
      hasLoadedRecentConversations
      onNewSession={(target) => started.push(target.displayName)}
      onShowAllProjects={() => started.push('(all projects)')}
      t={t}
      {...overrides}
    />,
  );
  return started;
};

test('starts a chat in the open project with one click', () => {
  const started = renderRow({ selectedProject: web, recentConversations: [conversation('s1', 'p-docs')] });

  fireEvent.click(startButton('web'));

  assert.deepEqual(started, ['web']);
});

test('with no project open, uses the project of the latest conversation', () => {
  const started = renderRow({ recentConversations: [conversation('s1', 'p-docs'), conversation('s2', 'p-api')] });

  fireEvent.click(startButton('docs'));

  assert.deepEqual(started, ['docs']);
});

test('with nothing to go by, uses the first project', () => {
  // A conversation of a project that is no longer in the sidebar says nothing.
  const started = renderRow({ recentConversations: [conversation('s1', 'p-removed')] });

  fireEvent.click(startButton('api'));

  assert.deepEqual(started, ['api']);
});

test('with no project open, waits for the conversations before naming a project', () => {
  // The list is fetched when the tab opens. Until it has answered, "the first
  // project" would be a guess the button drops a moment later.
  const { rerender } = render(
    <SidebarNewConversation projects={[api, web, docs]} selectedProject={null} recentConversations={[]} hasLoadedRecentConversations={false} onNewSession={() => {}} onShowAllProjects={() => {}} t={t} />,
  );
  assert.ok(screen.queryByTestId('conversations-new-session') === null);

  rerender(
    <SidebarNewConversation projects={[api, web, docs]} selectedProject={null} recentConversations={[conversation('s1', 'p-docs')]} hasLoadedRecentConversations onNewSession={() => {}} onShowAllProjects={() => {}} t={t} />,
  );
  assert.ok(startButton('docs'));
});

test('an open project needs no wait: it is the target whatever was used last', () => {
  const started = renderRow({ selectedProject: web, hasLoadedRecentConversations: false });

  fireEvent.click(startButton('web'));

  assert.deepEqual(started, ['web']);
});

test('the open project is the target also when it is not among the listed projects', () => {
  // An archived session is open: its project is not one of the active ones.
  const archived = project('p-archived', 'old-site');
  const started = renderRow({ selectedProject: archived, recentConversations: [conversation('s1', 'p-docs')] });

  fireEvent.click(startButton('old-site'));
  assert.deepEqual(started, ['old-site']);

  // The active projects are still one click away.
  fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));
  assert.deepEqual(screen.getAllByRole('menuitem').map((item) => item.textContent), ['docs', 'api', 'web']);
});

test('a menu longer than the screen is kept on it and scrolls inside itself', () => {
  const many = Array.from({ length: 14 }, (_, index) => project(`p-${index}`, `project-${index}`));
  const innerHeight = window.innerHeight;
  // A phone held sideways.
  window.innerHeight = 375;
  try {
    renderRow({ projects: many, selectedProject: many[0] });
    fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));

    const menu = screen.getByRole('menu');
    // Eight pixels from the top of the screen to eight from its bottom.
    assert.equal(menu.style.top, '8px');
    assert.equal(menu.style.maxHeight, '359px');
    assert.match(menu.className, /overflow-y-auto/);

    // Scrolling the list to reach "All projects" must not close it...
    fireEvent.scroll(menu);
    assert.ok(screen.getByRole('menuitem', { name: 'All projects' }));

    // ...while the page scrolling under it still does.
    fireEvent.scroll(document);
    assert.ok(screen.queryByRole('menu') === null);
  } finally {
    window.innerHeight = innerHeight;
  }
});

test('the menu starts a chat in another project, most recently used first', () => {
  const started = renderRow({ selectedProject: api, recentConversations: [conversation('s1', 'p-docs'), conversation('s2', 'p-docs')] });

  fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));
  const items = screen.getAllByRole('menuitem');
  assert.deepEqual(items.map((item) => item.textContent), ['docs', 'web']);

  fireEvent.click(items[1]);

  assert.deepEqual(started, ['web']);
});

test('with more projects than the menu holds, it ends in a way to the full list', () => {
  const many = Array.from({ length: 14 }, (_, index) => project(`p-${index}`, `project-${index}`));
  const started = renderRow({ projects: many, selectedProject: many[0], recentConversations: [conversation('s1', 'p-13')] });

  fireEvent.click(screen.getByRole('button', { name: 'New Session in another project' }));
  const items = screen.getAllByRole('menuitem').map((item) => item.textContent);

  // Ten projects, the most recently used first, then the way out.
  assert.equal(items.length, 11);
  assert.equal(items[0], 'project-13');
  assert.equal(items[10], 'All projects');

  fireEvent.click(screen.getByRole('menuitem', { name: 'All projects' }));
  assert.deepEqual(started, ['(all projects)']);
});

test('offers no menu for a single project, and nothing at all without one', () => {
  const { unmount } = render(
    <SidebarNewConversation projects={[api]} selectedProject={null} recentConversations={[]} hasLoadedRecentConversations onNewSession={() => {}} onShowAllProjects={() => {}} t={t} />,
  );
  assert.ok(startButton('api'));
  assert.ok(screen.queryByRole('button', { name: 'New Session in another project' }) === null);
  unmount();

  const { container } = render(
    <SidebarNewConversation projects={[]} selectedProject={null} recentConversations={[]} hasLoadedRecentConversations onNewSession={() => {}} onShowAllProjects={() => {}} t={t} />,
  );
  assert.equal(container.innerHTML, '');
});
