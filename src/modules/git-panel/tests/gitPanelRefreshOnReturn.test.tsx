import assert from 'node:assert/strict';

import { render, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

/**
 * The workspace keeps the panel mounted while another tool is in its side
 * panel, so that the view and the commit message the user left are still
 * there. An agent may change files in the meantime, so the panel asks git for
 * the status again when it comes back into view, and only then.
 */

const status = vi.fn(async () => ({ json: async () => ({ branch: 'main', hasCommits: true }) }));
// Asked for in the same breath as the status, so a count of these tells when a refresh has gone out whole.
const branches = vi.fn(async () => ({ json: async () => ({ branches: ['main'] }) }));

vi.mock('@/shared/hooks/useSelectedProvider', () => ({ useSelectedProvider: () => 'claude' }));

vi.mock('@/shared/api', () => ({
  api: {
    git: {
      status,
      branches,
      remoteStatus: async () => ({ json: async () => ({ hasRemote: false }) }),
    },
  },
}));

const { default: GitPanel } = await import('@/modules/git-panel/GitPanel');

const project = (projectId: string) => ({ projectId, fullPath: `/workspace/${projectId}` }) as Project;

beforeEach(() => {
  status.mockClear();
  branches.mockClear();
});

test('a panel that comes back into view asks git for the status again', async () => {
  const selectedProject = project('one');
  const { rerender } = render(<GitPanel selectedProject={selectedProject} isVisible />);
  await waitFor(() => assert.equal(status.mock.calls.length, 1));

  rerender(<GitPanel selectedProject={selectedProject} isVisible={false} />);
  assert.equal(status.mock.calls.length, 1, 'a hidden panel asks nothing');

  rerender(<GitPanel selectedProject={selectedProject} isVisible />);

  await waitFor(() => assert.equal(status.mock.calls.length, 2));
});

test('a panel that comes back on another project asks once, not twice', async () => {
  const selectedProject = project('one');
  const { rerender } = render(<GitPanel selectedProject={selectedProject} isVisible />);
  await waitFor(() => assert.equal(status.mock.calls.length, 1));
  rerender(<GitPanel selectedProject={selectedProject} isVisible={false} />);

  rerender(<GitPanel selectedProject={project('two')} isVisible />);

  // Once the branches of the new project were asked for, its whole refresh has gone out: a
  // second one would have asked for the status again by now.
  await waitFor(() => assert.equal((branches.mock.calls.at(-1) as unknown[] | undefined)?.[0], 'two'));
  assert.equal(status.mock.calls.length, 2);
  assert.equal((status.mock.calls[1] as unknown[])[0], 'two');
});

test('a panel that was always in view asks once', async () => {
  const selectedProject = project('one');
  const { rerender } = render(<GitPanel selectedProject={selectedProject} />);
  await waitFor(() => assert.equal(status.mock.calls.length, 1));

  rerender(<GitPanel selectedProject={selectedProject} />);

  assert.equal(status.mock.calls.length, 1);
});

test('a panel in view asks git again when the host reports a finished run, and a hidden one waits', async () => {
  const selectedProject = project('one');
  const { rerender } = render(<GitPanel selectedProject={selectedProject} isVisible refreshSignal={0} />);
  await waitFor(() => assert.equal(status.mock.calls.length, 1));

  rerender(<GitPanel selectedProject={selectedProject} isVisible refreshSignal={1} />);
  await waitFor(() => assert.equal(status.mock.calls.length, 2));

  rerender(<GitPanel selectedProject={selectedProject} isVisible={false} refreshSignal={1} />);
  rerender(<GitPanel selectedProject={selectedProject} isVisible={false} refreshSignal={2} />);
  assert.equal(status.mock.calls.length, 2, 'a hidden panel asks nothing');

  rerender(<GitPanel selectedProject={selectedProject} isVisible refreshSignal={2} />);

  await waitFor(() => assert.equal(status.mock.calls.length, 3));
});

