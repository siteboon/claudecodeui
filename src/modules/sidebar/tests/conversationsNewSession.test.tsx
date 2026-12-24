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
    <SidebarNewConversation projects={[api]} selectedProject={null} recentConversations={[]} onNewSession={() => {}} onShowAllProjects={() => {}} t={t} />,
  );
  assert.ok(startButton('api'));
  assert.equal(screen.queryByRole('button', { name: 'New Session in another project' }), null);
  unmount();

  const { container } = render(
    <SidebarNewConversation projects={[]} selectedProject={null} recentConversations={[]} onNewSession={() => {}} onShowAllProjects={() => {}} t={t} />,
  );
  assert.equal(container.innerHTML, '');
});
