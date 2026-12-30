import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Project } from '@/shared/types';
import { useOpenFiles } from '@/modules/code-editor/hooks/useOpenFiles';

/**
 * The files open in the code editor. Several stay open at once, each a tab of
 * the workspace's side panel with an editor of its own, so opening a file no
 * longer puts another one's unsaved text at stake. What can still lose text,
 * and therefore asks first: closing a file from its tab, and loading a diff
 * again over one that was edited.
 */

const project = (projectId: string): Project => ({
  projectId, displayName: projectId, fullPath: `/${projectId}`, path: `/${projectId}`,
});
const repo = project('repo');

const renderOpenFiles = (selectedProject: Project | null = repo) => renderHook(
  (props: { selectedProject: Project | null }) => useOpenFiles(props),
  { initialProps: { selectedProject } },
);

type OpenFiles = ReturnType<typeof renderOpenFiles>['result'];
const paths = (openFiles: OpenFiles) => openFiles.current.projectFiles.map((openFile) => openFile.file.path);
const frontPath = (openFiles: OpenFiles) => (
  openFiles.current.projectFiles.find((openFile) => openFile.key === openFiles.current.frontKey)?.file.path ?? null
);
const keyOf = (openFiles: OpenFiles, path: string, isDiff = false) => {
  const found = openFiles.current.openFiles.find((openFile) => openFile.file.path === path && openFile.isDiff === isDiff);
  if (!found) throw new Error(`${path} is not open`);
  return found.key;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('opening files', () => {
  it('adds each file as a tab after the others, with the newest in front', () => {
    const { result } = renderOpenFiles();

    act(() => { result.current.openFile('/repo/a.ts'); });
    act(() => { result.current.openFile('/repo/b.ts'); });

    expect(paths(result)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(frontPath(result)).toBe('/repo/b.ts');
    expect(result.current.projectFiles[1].file).toMatchObject({ name: 'b.ts', projectId: 'repo' });
    expect(result.current.projectFiles[1].projectPath).toBe('/repo');
  });

  it('never asks about the unsaved text of another file, which stays open with it', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    act(() => result.current.setFileUnsaved(keyOf(result, '/repo/a.ts'), true));

    let opened: boolean | null = null;
    act(() => { opened = result.current.openFile('/repo/b.ts'); });

    expect(confirm).not.toHaveBeenCalled();
    expect(opened).toBe(true);
    expect(paths(result)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(result.current.unsavedKeys.has(keyOf(result, '/repo/a.ts'))).toBe(true);
  });

  it('brings a file that is already open to the front, and leaves its editor alone', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    act(() => { result.current.openFile('/repo/b.ts'); });
    const before = result.current.projectFiles[0];
    act(() => result.current.setFileUnsaved(before.key, true));

    act(() => { result.current.openFile('/repo/a.ts'); });

    expect(paths(result)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(frontPath(result)).toBe('/repo/a.ts');
    // The same object: the editor is handed nothing new, so it neither reloads nor jumps.
    expect(result.current.projectFiles[0]).toBe(before);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('has a saved file read again when it is opened again, as it may have changed on disk since', () => {
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    const first = result.current.projectFiles[0].file;

    // An agent edited the file; the user clicks it in the tree to look.
    act(() => { result.current.openFile('/repo/a.ts'); });

    const second = result.current.projectFiles[0].file;
    expect(second.reloadToken).not.toBe(first.reloadToken);
    expect(second.path).toBe('/repo/a.ts');

    // With unsaved text it is never read again: that would drop the text.
    act(() => result.current.setFileUnsaved(keyOf(result, '/repo/a.ts'), true));
    act(() => { result.current.openFile('/repo/a.ts'); });
    act(() => { result.current.openFile('/repo/a.ts', null, 7); });

    expect(result.current.projectFiles[0].file.reloadToken).toBe(second.reloadToken);
    expect(result.current.projectFiles[0].file.line).toBe(7);
  });

  it('knows a file by where it is, however its path was written', () => {
    const { result } = renderOpenFiles();
    // The tree gives the whole path; Source Control and some chat links give it from the project's folder.
    act(() => { result.current.openFile('/repo/src/a.ts'); });
    act(() => result.current.setFileUnsaved(keyOf(result, '/repo/src/a.ts'), true));
    const opened = result.current.projectFiles[0].file;

    act(() => { result.current.openFile('src/a.ts'); });
    act(() => { result.current.openFile('./src/a.ts', null, 3); });
    // A link in the chat on a Windows server is written with the other slash.
    act(() => { result.current.openFile('\\repo\\src\\a.ts'); });

    expect(result.current.projectFiles).toHaveLength(1);
    // The editor keeps the path it loaded: a new one would make it read the file again
    // and drop the unsaved text.
    expect(result.current.projectFiles[0].file.path).toBe(opened.path);
    expect(result.current.projectFiles[0].file.reloadToken).toBe(opened.reloadToken);
  });

  it('hands an open file a new line to jump to, each time one is asked for', () => {
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts', null, 12); });
    const first = result.current.projectFiles[0].file;

    act(() => { result.current.openFile('/repo/a.ts', null, 12); });

    // A new file object is how the editor learns that the same line was asked for again.
    expect(result.current.projectFiles[0].file).not.toBe(first);
    expect(result.current.projectFiles[0].file.line).toBe(12);
    expect(result.current.projectFiles).toHaveLength(1);
  });

  it('opens a diff of a file as a tab of its own beside the file', () => {
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });

    act(() => { result.current.openFile('/repo/a.ts', { old_string: 'a', new_string: 'b' }); });

    expect(result.current.projectFiles.map((openFile) => openFile.isDiff)).toEqual([false, true]);
    expect(result.current.frontKey).toBe(keyOf(result, '/repo/a.ts', true));
  });

  it('asks before loading a diff again over one that was edited, and keeps the edit when declined', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts', { old_string: 'a', new_string: 'b' }); });
    const edited = result.current.projectFiles[0];
    act(() => result.current.setFileUnsaved(edited.key, true));

    let opened: boolean | null = null;
    act(() => { opened = result.current.openFile('/repo/a.ts', { old_string: 'a', new_string: 'c' }); });

    expect(confirm).toHaveBeenCalledTimes(1);
    // Reported so the caller does not bring the tab to the front for a declined open.
    expect(opened).toBe(false);
    expect(result.current.projectFiles[0]).toBe(edited);

    confirm.mockReturnValue(true);
    act(() => { opened = result.current.openFile('/repo/a.ts', { old_string: 'a', new_string: 'c' }); });

    expect(opened).toBe(true);
    expect(result.current.projectFiles[0].file.diffInfo).toEqual({ old_string: 'a', new_string: 'c' });
  });
});

describe('the files of each project', () => {
  it('are the only tabs while that project is in view, and are there again on the way back', () => {
    const { result, rerender } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    act(() => { result.current.openFile('/repo/b.ts'); });
    act(() => result.current.selectFile(keyOf(result, '/repo/a.ts')));

    rerender({ selectedProject: project('docs') });

    expect(paths(result)).toEqual([]);
    expect(result.current.frontKey).toBeNull();
    // Still open, with their editors: only out of sight.
    expect(result.current.openFiles).toHaveLength(2);

    act(() => { result.current.openFile('/docs/guide.md'); });
    expect(paths(result)).toEqual(['/docs/guide.md']);

    rerender({ selectedProject: repo });

    expect(paths(result)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(frontPath(result)).toBe('/repo/a.ts');
  });

  it('treats the same path in another project as another file', () => {
    // Nested projects list the same absolute paths, and each reads the file through its own id.
    const { result, rerender } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/sub/a.ts'); });

    rerender({ selectedProject: project('sub') });
    act(() => { result.current.openFile('/repo/sub/a.ts'); });

    expect(result.current.openFiles.map((openFile) => openFile.file.projectId)).toEqual(['repo', 'sub']);
    expect(paths(result)).toEqual(['/repo/sub/a.ts']);
  });
});

describe('closing a file', () => {
  it('brings the tab on its right to the front, else the one on its left', () => {
    const { result } = renderOpenFiles();
    for (const name of ['a', 'b', 'c']) act(() => { result.current.openFile(`/repo/${name}.ts`); });
    act(() => result.current.selectFile(keyOf(result, '/repo/b.ts')));

    act(() => result.current.closeFile(keyOf(result, '/repo/b.ts')));
    expect(paths(result)).toEqual(['/repo/a.ts', '/repo/c.ts']);
    expect(frontPath(result)).toBe('/repo/c.ts');

    act(() => result.current.closeFile(keyOf(result, '/repo/c.ts')));
    expect(frontPath(result)).toBe('/repo/a.ts');

    act(() => result.current.closeFile(keyOf(result, '/repo/a.ts')));
    expect(result.current.frontKey).toBeNull();
  });

  it('leaves the tab in front where it is when another one is closed', () => {
    const { result } = renderOpenFiles();
    for (const name of ['a', 'b', 'c']) act(() => { result.current.openFile(`/repo/${name}.ts`); });

    act(() => result.current.closeFile(keyOf(result, '/repo/a.ts')));

    expect(frontPath(result)).toBe('/repo/c.ts');
  });

  it('from its tab asks first while it has unsaved text, and says whether it closed', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    const key = keyOf(result, '/repo/a.ts');
    act(() => result.current.setFileUnsaved(key, true));

    let closed: boolean | null = null;
    act(() => { closed = result.current.requestCloseFile(key); });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(closed).toBe(false);
    expect(paths(result)).toEqual(['/repo/a.ts']);

    confirm.mockReturnValue(true);
    act(() => { closed = result.current.requestCloseFile(key); });

    expect(closed).toBe(true);
    expect(paths(result)).toEqual([]);
  });

  it('from its tab asks nothing when its text is saved', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    const key = keyOf(result, '/repo/a.ts');
    act(() => result.current.setFileUnsaved(key, true));
    act(() => result.current.setFileUnsaved(key, false));

    let closed: boolean | null = null;
    act(() => { closed = result.current.requestCloseFile(key); });

    expect(confirm).not.toHaveBeenCalled();
    expect(closed).toBe(true);
  });
});

describe('the files of a project that is gone', () => {
  it('close with it when they are saved, and leave the files of the other projects open', () => {
    const { result, rerender } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    rerender({ selectedProject: project('docs') });
    act(() => { result.current.openFile('/docs/guide.md'); });
    act(() => { result.current.openFile('/docs/intro.md'); });
    act(() => result.current.popOutFile(keyOf(result, '/docs/intro.md')));

    act(() => result.current.closeProjectFiles('docs'));

    expect(result.current.openFiles.map((openFile) => openFile.file.path)).toEqual(['/repo/a.ts']);
    expect(result.current.poppedOutKey).toBeNull();
    expect(result.current.frontKey).toBeNull();
  });

  it('stay open when they hold unsaved text, which is never closed without a question', () => {
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    act(() => { result.current.openFile('/repo/b.ts'); });
    act(() => result.current.setFileUnsaved(keyOf(result, '/repo/a.ts'), true));

    act(() => result.current.closeProjectFiles('repo'));

    expect(paths(result)).toEqual(['/repo/a.ts']);
    expect(frontPath(result)).toBe('/repo/a.ts');
  });
});

describe('a file popped out into its own window', () => {
  it('is the one floating file, until it closes', () => {
    const { result } = renderOpenFiles();
    act(() => { result.current.openFile('/repo/a.ts'); });
    act(() => { result.current.openFile('/repo/b.ts'); });
    const key = keyOf(result, '/repo/a.ts');

    act(() => result.current.popOutFile(key));
    expect(result.current.poppedOutKey).toBe(key);

    act(() => result.current.closeFile(key));
    expect(result.current.poppedOutKey).toBeNull();
    expect(paths(result)).toEqual(['/repo/b.ts']);
  });
});

describe('the number of open files', () => {
  const openMany = (result: OpenFiles, count: number) => {
    for (let index = 1; index <= count; index += 1) act(() => { result.current.openFile(`/repo/file-${index}.ts`); });
  };

  it('stops at twelve: one more closes the file looked at longest ago', () => {
    const { result } = renderOpenFiles();
    openMany(result, 12);
    // Looked at again, so the oldest is now the second file.
    act(() => result.current.selectFile(keyOf(result, '/repo/file-1.ts')));

    act(() => { result.current.openFile('/repo/one-more.ts'); });

    expect(result.current.openFiles).toHaveLength(12);
    expect(paths(result)).not.toContain('/repo/file-2.ts');
    expect(paths(result)).toContain('/repo/file-1.ts');
    expect(frontPath(result)).toBe('/repo/one-more.ts');
  });

  it('never closes a file with unsaved text or the popped-out one to make room', () => {
    const { result } = renderOpenFiles();
    openMany(result, 12);
    act(() => result.current.setFileUnsaved(keyOf(result, '/repo/file-1.ts'), true));
    act(() => result.current.popOutFile(keyOf(result, '/repo/file-2.ts')));

    act(() => { result.current.openFile('/repo/one-more.ts'); });

    expect(paths(result)).toContain('/repo/file-1.ts');
    expect(paths(result)).toContain('/repo/file-2.ts');
    expect(paths(result)).not.toContain('/repo/file-3.ts');
  });

  it('counts a file that came to the front because the one before it closed as looked at', () => {
    const { result } = renderOpenFiles();
    openMany(result, 12);
    act(() => result.current.selectFile(keyOf(result, '/repo/file-1.ts')));
    // The second file takes its place on screen, without a click on its tab.
    act(() => result.current.closeFile(keyOf(result, '/repo/file-1.ts')));
    expect(frontPath(result)).toBe('/repo/file-2.ts');

    act(() => { result.current.openFile('/repo/more-1.ts'); });
    act(() => { result.current.openFile('/repo/more-2.ts'); });

    expect(paths(result)).toContain('/repo/file-2.ts');
    expect(paths(result)).not.toContain('/repo/file-3.ts');
  });

  it('does not close a file to make room when the one asked for was open already', () => {
    const { result } = renderOpenFiles();
    openMany(result, 12);
    for (const openFile of result.current.openFiles) act(() => result.current.setFileUnsaved(openFile.key, true));
    act(() => { result.current.openFile('/repo/one-more.ts'); });
    act(() => result.current.setFileUnsaved(keyOf(result, '/repo/file-5.ts'), false));

    // Thirteen are open, one of them saved. Bringing another to the front adds none.
    act(() => { result.current.openFile('/repo/file-1.ts'); });

    expect(result.current.openFiles).toHaveLength(13);
  });

  it('goes past twelve when every open file has unsaved text', () => {
    const { result } = renderOpenFiles();
    openMany(result, 12);
    for (const openFile of result.current.openFiles) act(() => result.current.setFileUnsaved(openFile.key, true));

    act(() => { result.current.openFile('/repo/one-more.ts'); });

    expect(result.current.openFiles).toHaveLength(13);
  });
});
