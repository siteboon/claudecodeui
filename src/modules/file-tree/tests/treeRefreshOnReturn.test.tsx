import assert from 'node:assert/strict';

import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';

/**
 * The workspace keeps the tree mounted while another tool is in its side
 * panel, so that the folders the user opened stay open. An agent may write
 * files in the meantime, so the tree reads the project again when it comes
 * back into view, and only then.
 */

const ROOT = '/repo';
let filesOnDisk = [{ type: 'file', name: 'first.md', path: `${ROOT}/first.md` }];
const getFiles = vi.fn(async () => ({ ok: true, json: async () => filesOnDisk }));

vi.mock('@/shared/api', () => ({ api: { getFiles } }));

const { default: FileTree } = await import('@/modules/file-tree/FileTree');

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: ROOT, path: ROOT };

beforeEach(() => {
  getFiles.mockClear();
  filesOnDisk = [{ type: 'file', name: 'first.md', path: `${ROOT}/first.md` }];
});

test('a tree that comes back into view lists a file written while it was hidden', async () => {
  const { rerender } = render(<FileTree selectedProject={project} isVisible />);
  await waitFor(() => assert.ok(screen.getByText('first.md')));
  assert.equal(getFiles.mock.calls.length, 1, 'opening the tree reads the files once');

  rerender(<FileTree selectedProject={project} isVisible={false} />);
  filesOnDisk = [...filesOnDisk, { type: 'file', name: 'written-by-agent.md', path: `${ROOT}/written-by-agent.md` }];
  assert.equal(getFiles.mock.calls.length, 1, 'a hidden tree asks nothing');

  rerender(<FileTree selectedProject={project} isVisible />);

  await waitFor(() => assert.ok(screen.getByText('written-by-agent.md')));
  assert.equal(getFiles.mock.calls.length, 2);
});

test('a tree that comes back on another project reads that project once, not twice', async () => {
  const otherProject: Project = { projectId: 'p2', displayName: 'other', fullPath: '/other', path: '/other' };
  const { rerender } = render(<FileTree selectedProject={project} isVisible />);
  await waitFor(() => assert.ok(screen.getByText('first.md')));
  rerender(<FileTree selectedProject={project} isVisible={false} />);

  rerender(<FileTree selectedProject={otherProject} isVisible />);

  await waitFor(() => assert.equal(getFiles.mock.calls.length, 2));
  assert.equal((getFiles.mock.calls[1] as unknown[])[0], 'p2');
});

test('a tree that was always in view reads the files once', async () => {
  const { rerender } = render(<FileTree selectedProject={project} />);
  await waitFor(() => assert.ok(screen.getByText('first.md')));

  rerender(<FileTree selectedProject={project} />);

  assert.equal(getFiles.mock.calls.length, 1);
});

test('a tree in view lists a file written by a run the host reports as finished', async () => {
  const { rerender } = render(<FileTree selectedProject={project} isVisible refreshSignal={0} />);
  await waitFor(() => assert.ok(screen.getByText('first.md')));
  filesOnDisk = [...filesOnDisk, { type: 'file', name: 'written-by-agent.md', path: `${ROOT}/written-by-agent.md` }];

  rerender(<FileTree selectedProject={project} isVisible refreshSignal={1} />);

  await waitFor(() => assert.ok(screen.getByText('written-by-agent.md')));
  assert.equal(getFiles.mock.calls.length, 2);
});

test('a hidden tree waits for its return to read what a finished run wrote, and reads it once', async () => {
  const { rerender } = render(<FileTree selectedProject={project} isVisible refreshSignal={0} />);
  await waitFor(() => assert.ok(screen.getByText('first.md')));
  rerender(<FileTree selectedProject={project} isVisible={false} refreshSignal={0} />);
  filesOnDisk = [...filesOnDisk, { type: 'file', name: 'written-by-agent.md', path: `${ROOT}/written-by-agent.md` }];

  rerender(<FileTree selectedProject={project} isVisible={false} refreshSignal={1} />);
  assert.equal(getFiles.mock.calls.length, 1, 'a hidden tree asks nothing');

  rerender(<FileTree selectedProject={project} isVisible refreshSignal={1} />);

  await waitFor(() => assert.ok(screen.getByText('written-by-agent.md')));
  assert.equal(getFiles.mock.calls.length, 2);
});

