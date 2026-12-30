import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import '@/modules/i18n';
import FileTree from '@/modules/file-tree/FileTree';
import type { Project } from '@/shared/types';

/**
 * Pressing Enter in the Files tab's name input used to send the name twice. The input
 * is disabled while the request runs, a browser takes focus off a disabled input, and
 * the input treated every loss of focus as "confirm". A new file was created and then
 * refused as "File already exists"; a rename succeeded and then failed with "File or
 * directory not found".
 *
 * Losing focus must still confirm a name the user typed and clicked away from. It must
 * not send a name a second time.
 */

const ROOT = '/repo';
const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: ROOT, path: ROOT };

type CreateRequest = { path: string; type: string; name: string };
type RenameRequest = { oldPath: string; newName: string };

// The files the stubbed server holds, by their path below the project folder, and every
// create and rename it was asked for.
let fileNames: string[] = [];
let createRequests: CreateRequest[] = [];
let renameRequests: RenameRequest[] = [];

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type ListedEntry = { type: 'file' | 'directory'; name: string; path: string; children?: ListedEntry[] };

// The files as the server lists them: a file in a folder is a child of that folder.
const listFiles = () => {
  const entries: ListedEntry[] = [];
  for (const filePath of fileNames) {
    const [first, ...rest] = filePath.split('/');
    if (rest.length === 0) {
      entries.push({ type: 'file', name: first, path: `${ROOT}/${first}` });
      continue;
    }
    let folder = entries.find((entry) => entry.type === 'directory' && entry.name === first);
    if (!folder) {
      folder = { type: 'directory', name: first, path: `${ROOT}/${first}`, children: [] };
      entries.push(folder);
    }
    folder.children?.push({ type: 'file', name: rest.join('/'), path: `${ROOT}/${filePath}` });
  }
  return entries;
};

// Answers the way the real routes do: a name that exists cannot be created again, and a
// file that is gone cannot be renamed.
const stubbedServer = async (url: string, options: { body?: string } = {}) => {
  if (url === '/api/file-tree/upload-limits') {
    return answer(200, { maximumFileSizeMegabytes: 300, maximumFileCount: 20 });
  }
  if (url === '/api/file-tree/projects/p1/files/create') {
    const request = JSON.parse(options.body ?? '{}') as CreateRequest;
    createRequests.push(request);
    if (fileNames.includes(request.name)) {
      return answer(409, { error: 'File already exists' });
    }
    fileNames.push(request.name);
    return answer(200, { success: true });
  }
  if (url === '/api/file-tree/projects/p1/files/rename') {
    const request = JSON.parse(options.body ?? '{}') as RenameRequest;
    renameRequests.push(request);
    const oldName = request.oldPath.slice(ROOT.length + 1);
    // A renamed file stays in its folder.
    const newName = [...oldName.split('/').slice(0, -1), request.newName].join('/');
    if (!fileNames.includes(oldName)) {
      return answer(404, { error: 'File or directory not found' });
    }
    if (fileNames.includes(newName)) {
      return answer(409, { error: 'A file or directory with this name already exists' });
    }
    fileNames = fileNames.map((name) => (name === oldName ? newName : name));
    return answer(200, { success: true });
  }
  if (url.startsWith('/api/file-tree/projects/p1/files')) {
    return answer(200, listFiles());
  }
  throw new Error(`unexpected request ${url}`);
};

beforeEach(() => {
  fileNames = ['README.md'];
  createRequests = [];
  renameRequests = [];
  vi.stubGlobal('fetch', vi.fn(stubbedServer));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// From here on the test owns the clock: the input acts on a blur 100 ms after it
// happens, and "nothing more is sent" can only be shown by letting that time pass.
const openNewFileInput = async (name: string) => {
  render(<FileTree selectedProject={project} />);
  await screen.findByText('README.md');
  fireEvent.click(screen.getByRole('button', { name: 'New File (Cmd+N)' }));
  const input = screen.getByDisplayValue<HTMLInputElement>('untitled.txt');
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: name } });
  return input;
};

const openRenameInput = async (fileName: string, newName: string, { inFolder }: { inFolder?: string } = {}) => {
  render(<FileTree selectedProject={project} />);
  if (inFolder) {
    // A folder is closed until it is clicked.
    fireEvent.click(await screen.findByText(inFolder));
  }
  fireEvent.contextMenu(await screen.findByText(fileName));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
  const input = screen.getByDisplayValue<HTMLInputElement>(fileName);
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: newName } });
  return input;
};

// A browser takes focus off an input that becomes disabled while it has focus. jsdom
// leaves the focus where it was, so the test hands the input the blur a browser gives it.
const blurAsTheBrowserDoes = (input: HTMLInputElement) => {
  assert.equal(input.disabled, true, 'the input is disabled while its name is being sent');
  fireEvent.blur(input);
};

const serverAnswers = () => act(async () => {
  await vi.advanceTimersByTimeAsync(0);
});

// Long enough for the wait after a blur and for every answer, short enough that the
// toast (3 s) is still on screen.
const everythingSettles = () => act(async () => {
  await vi.advanceTimersByTimeAsync(1000);
});

test('pressing Enter creates the file once', async () => {
  const input = await openNewFileInput('notes.md');

  fireEvent.keyDown(input, { key: 'Enter' });
  blurAsTheBrowserDoes(input);
  await everythingSettles();

  assert.deepEqual(createRequests, [{ path: '', type: 'file', name: 'notes.md' }]);
  assert.ok(screen.getByText('File created successfully'));
  assert.equal(screen.queryByText('File already exists'), null);
  assert.ok(screen.getByText('notes.md'), 'the new file is listed');
});

test('clicking away from the input creates the file once', async () => {
  const input = await openNewFileInput('notes.md');

  fireEvent.blur(input);
  await everythingSettles();

  assert.deepEqual(createRequests, [{ path: '', type: 'file', name: 'notes.md' }]);
  assert.ok(screen.getByText('File created successfully'));
});

for (const blurArrives of ['before', 'after'] as const) {
  test(`a refused name is not sent again by a blur that arrives ${blurArrives} the answer`, async () => {
    const input = await openNewFileInput('README.md');

    fireEvent.keyDown(input, { key: 'Enter' });
    if (blurArrives === 'after') {
      await serverAnswers();
    }
    fireEvent.blur(input);
    await everythingSettles();

    assert.deepEqual(createRequests.map((request) => request.name), ['README.md']);
    assert.ok(screen.getByText('File already exists'));
    assert.ok(screen.getByDisplayValue('README.md'), 'the input stays open so the name can be changed');
  });
}

test('a refused name that was changed is sent when the input loses focus', async () => {
  const input = await openNewFileInput('README.md');
  fireEvent.keyDown(input, { key: 'Enter' });
  blurAsTheBrowserDoes(input);
  await everythingSettles();

  fireEvent.change(input, { target: { value: 'CHANGELOG.md' } });
  fireEvent.blur(input);
  await everythingSettles();

  assert.deepEqual(createRequests.map((request) => request.name), ['README.md', 'CHANGELOG.md']);
  assert.ok(screen.getByText('File created successfully'));
});

test('pressing Enter again sends a refused name again', async () => {
  const input = await openNewFileInput('README.md');
  fireEvent.keyDown(input, { key: 'Enter' });
  blurAsTheBrowserDoes(input);
  await everythingSettles();

  fireEvent.keyDown(input, { key: 'Enter' });
  await everythingSettles();

  assert.deepEqual(createRequests.map((request) => request.name), ['README.md', 'README.md']);
});

test('pressing Enter renames the file once', async () => {
  const input = await openRenameInput('README.md', 'GUIDE.md');

  fireEvent.keyDown(input, { key: 'Enter' });
  blurAsTheBrowserDoes(input);
  await everythingSettles();

  assert.deepEqual(renameRequests, [{ oldPath: `${ROOT}/README.md`, newName: 'GUIDE.md' }]);
  assert.ok(screen.getByText('Renamed successfully'));
  assert.equal(screen.queryByText('File or directory not found'), null);
  assert.ok(screen.getByText('GUIDE.md'), 'the file is listed under its new name');
});

test('clicking away from the input renames the file once', async () => {
  const input = await openRenameInput('README.md', 'GUIDE.md');

  fireEvent.blur(input);
  await everythingSettles();

  assert.deepEqual(renameRequests, [{ oldPath: `${ROOT}/README.md`, newName: 'GUIDE.md' }]);
  assert.ok(screen.getByText('Renamed successfully'));
});

test('a refused new name is not sent again when the input loses focus', async () => {
  fileNames = ['README.md', 'GUIDE.md'];
  const input = await openRenameInput('README.md', 'GUIDE.md');

  fireEvent.keyDown(input, { key: 'Enter' });
  blurAsTheBrowserDoes(input);
  await everythingSettles();

  assert.deepEqual(renameRequests, [{ oldPath: `${ROOT}/README.md`, newName: 'GUIDE.md' }]);
  assert.ok(screen.getByText('A file or directory with this name already exists'));
});

test('a refused new name is not sent again by a blur that comes after the answer', async () => {
  fileNames = ['README.md', 'GUIDE.md'];
  const input = await openRenameInput('README.md', 'GUIDE.md');

  fireEvent.keyDown(input, { key: 'Enter' });
  await serverAnswers();
  fireEvent.blur(input);
  await everythingSettles();

  assert.deepEqual(renameRequests, [{ oldPath: `${ROOT}/README.md`, newName: 'GUIDE.md' }]);
  assert.ok(screen.getByText('A file or directory with this name already exists'));
});

test('clicking away from the input renames a file inside a folder once', async () => {
  fileNames = ['README.md', 'docs/guide.md'];
  const input = await openRenameInput('guide.md', 'manual.md', { inFolder: 'docs' });

  fireEvent.blur(input);
  await everythingSettles();

  assert.deepEqual(renameRequests, [{ oldPath: `${ROOT}/docs/guide.md`, newName: 'manual.md' }]);
  assert.ok(screen.getByText('Renamed successfully'));
});

// Escape wins over a blur that came just before it: the name the input lost focus with
// is waiting to be confirmed, and must not be.
test('Escape right after the input lost focus cancels the new file', async () => {
  const input = await openNewFileInput('notes.md');

  fireEvent.blur(input);
  fireEvent.keyDown(input, { key: 'Escape' });
  await everythingSettles();

  assert.deepEqual(createRequests, []);
  assert.equal(screen.queryByDisplayValue('notes.md'), null, 'the input is closed');
});

test('Escape right after the input lost focus cancels the rename', async () => {
  const input = await openRenameInput('README.md', 'GUIDE.md');

  fireEvent.blur(input);
  fireEvent.keyDown(input, { key: 'Escape' });
  await everythingSettles();

  assert.deepEqual(renameRequests, []);
  assert.ok(screen.getByText('README.md'), 'the file keeps its name');
});

// The wait after a blur passes and the name is sent, but no answer has come yet.
const blurDelayPasses = () => act(() => {
  vi.advanceTimersByTime(100);
});

test('a new name typed for a file is sent when New File is clicked, and no file is created', async () => {
  const renameInput = await openRenameInput('README.md', 'GUIDE.md');

  // A click on the button: the input loses focus when the mouse goes down, the click follows.
  fireEvent.blur(renameInput);
  fireEvent.click(screen.getByRole('button', { name: 'New File (Cmd+N)' }));
  const createInput = screen.getByDisplayValue<HTMLInputElement>('untitled.txt');
  blurDelayPasses();
  // The rename is on its way, which disables the new input as well.
  blurAsTheBrowserDoes(createInput);
  await everythingSettles();

  assert.deepEqual(renameRequests, [{ oldPath: `${ROOT}/README.md`, newName: 'GUIDE.md' }]);
  assert.deepEqual(createRequests, [], 'the default name was not confirmed by anyone');
  assert.ok(screen.getByDisplayValue('untitled.txt'), 'the new file still waits for its name');
});

test('a name typed for a new file is sent when another file is renamed, and that file keeps its name', async () => {
  const createInput = await openNewFileInput('notes.md');

  // The focus leaves the input, and before the wait is over another name input opens.
  fireEvent.blur(createInput);
  fireEvent.contextMenu(screen.getByText('README.md'));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
  const renameInput = screen.getByDisplayValue<HTMLInputElement>('README.md');
  blurDelayPasses();
  blurAsTheBrowserDoes(renameInput);
  await everythingSettles();

  assert.deepEqual(createRequests, [{ path: '', type: 'file', name: 'notes.md' }]);
  assert.deepEqual(renameRequests, []);
});

test('a new file name typed after a refused one was sent is sent by the next blur', async () => {
  const input = await openNewFileInput('README.md');

  // Away from the input and back into it to type on, before the wait after the blur is over.
  fireEvent.blur(input);
  fireEvent.change(input, { target: { value: 'CHANGELOG.md' } });
  await everythingSettles();
  assert.deepEqual(createRequests.map((request) => request.name), ['README.md']);
  assert.ok(screen.getByText('File already exists'));

  fireEvent.blur(input);
  await everythingSettles();

  assert.deepEqual(createRequests.map((request) => request.name), ['README.md', 'CHANGELOG.md']);
});

test('a new name for a file typed after a refused one was sent is sent by the next blur', async () => {
  fileNames = ['README.md', 'GUIDE.md'];
  const input = await openRenameInput('README.md', 'GUIDE.md');

  fireEvent.blur(input);
  fireEvent.change(input, { target: { value: 'MANUAL.md' } });
  await everythingSettles();
  assert.deepEqual(renameRequests.map((request) => request.newName), ['GUIDE.md']);

  fireEvent.blur(input);
  await everythingSettles();

  assert.deepEqual(renameRequests.map((request) => request.newName), ['GUIDE.md', 'MANUAL.md']);
});
