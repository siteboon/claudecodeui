import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import ProjectCreationWizard from '@/modules/project-creation-wizard/ProjectCreationWizard';

/**
 * Regression guard for #2088: the GitHub authentication card made step 1
 * taller than a laptop viewport at 100% zoom, and because the whole panel was
 * the scroll container (with no height cap on desktop) the header and the
 * Cancel/Next footer were pushed off screen. jsdom does no layout, so this
 * checks the structure that keeps them reachable: the panel is a height-capped
 * flex column and only the step body scrolls.
 */

vi.mock('@/modules/project-creation-wizard/utils/workspaceApi', () => ({
  fetchGithubTokenCredentials: vi.fn(async () => [
    { id: 1, credential_name: 'Work token', is_active: true },
  ]),
  browseFilesystemFolders: vi.fn(async () => ({ suggestions: [] })),
  cloneWorkspaceWithProgress: vi.fn(),
  createProjectRequest: vi.fn(),
}));

test('keeps the header and footer outside the scrolling step body', async () => {
  render(<ProjectCreationWizard onClose={() => undefined} />);

  const githubUrlInput = screen.getByPlaceholderText('https://github.com/username/repository');
  fireEvent.change(githubUrlInput, { target: { value: 'https://github.com/siteboon/claudecodeui' } });
  await waitFor(() => screen.getByText('GitHub Authentication (Optional)'));

  const title = screen.getByRole('heading', { name: 'Create New Project' });
  const nextButton = screen.getByRole('button', { name: /Next/ });
  const cancelButton = screen.getByRole('button', { name: 'Cancel' });

  const scrollRegion = githubUrlInput.closest('.overflow-y-auto');
  assert.ok(scrollRegion, 'the step fields should sit inside a scroll region');
  assert.equal(scrollRegion.contains(title), false, 'the header should not scroll away with the fields');
  assert.equal(scrollRegion.contains(nextButton), false, 'Next should not scroll away with the fields');
  assert.equal(scrollRegion.contains(cancelButton), false, 'Cancel should not scroll away with the fields');

  const panel = scrollRegion.parentElement;
  assert.ok(panel, 'the scroll region should sit inside the dialog panel');
  assert.ok(panel.contains(title) && panel.contains(nextButton));
  assert.ok(panel.classList.contains('flex') && panel.classList.contains('flex-col'));
  assert.ok(
    [...panel.classList].some((className) => className.startsWith('sm:max-h-')),
    'the panel should be capped to the viewport height on desktop',
  );
});
