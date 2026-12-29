import path from 'node:path';

import type { GitProcessRunner } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

type SelectedFileInput = {
  repositoryRootPath: string;
  /** The path as `git status` lists it: relative to the repository root. */
  file: string;
  runCommand: GitProcessRunner;
  fileSystem: Pick<typeof import('node:fs/promises'), 'lstat' | 'rm' | 'unlink'>;
};

const UNTRACKED = '??';

function refuse(message: string, code: string): AppError {
  return new AppError(message, { code, statusCode: 400 });
}

function runGitOnFile({ repositoryRootPath, file, runCommand }: SelectedFileInput, args: string[]) {
  return runCommand('git', ['--literal-pathspecs', ...args, '--', file], { cwd: repositoryRootPath });
}

/**
 * Returns the two-letter status codes git lists for exactly this path.
 *
 * Asked about a folder, git answers with the files inside it, so an answer alone does
 * not mean the path itself is a changed file. A path can have two codes: removed from
 * the index but still on disk is both `D ` and `??`.
 */
async function readStatusCodes(input: SelectedFileInput): Promise<string[]> {
  // --no-renames keeps every entry to a single path.
  const { stdout } = await runGitOnFile(input, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']);
  return stdout
    .split('\0')
    .filter((entry) => entry.slice(3) === input.file)
    .map((entry) => entry.slice(0, 2));
}

async function removeUntracked({ repositoryRootPath, file, fileSystem }: SelectedFileInput): Promise<void> {
  const absolutePath = path.join(repositoryRootPath, file);
  // Git ends a path with `/` only for a repository inside this one, which it lists as a
  // single entry. Anything else is one file, and unlink cannot remove a folder.
  if (file.endsWith('/')) {
    await fileSystem.rm(absolutePath, { recursive: true, force: true });
  } else {
    await fileSystem.unlink(absolutePath);
  }
}

/**
 * True when a folder now has the name of the file, or a file or symlink the name of one
 * of its folders. Git would delete it, new files included, to put the committed file back.
 */
async function isPlaceTaken({ repositoryRootPath, file, fileSystem }: SelectedFileInput): Promise<boolean> {
  const names = file.split('/');
  // One step at a time: lstat of the whole path would look through a symlinked folder.
  for (let depth = 1; depth <= names.length; depth += 1) {
    try {
      const stats = await fileSystem.lstat(path.join(repositoryRootPath, ...names.slice(0, depth)));
      const isFileItself = depth === names.length;
      if (stats.isDirectory() === isFileItself) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
}

/** Used by the Git routes module to delete a new file selected in the Changes list. */
export async function deleteUntrackedFile(input: SelectedFileInput): Promise<void> {
  const codes = await readStatusCodes(input);
  if (!codes.includes(UNTRACKED)) {
    throw refuse(`"${input.file}" is not listed as a new file, so nothing was deleted.`, 'GIT_FILE_NOT_UNTRACKED');
  }
  await removeUntracked(input);
}

/** Used by the Git routes module to take a file selected in the Changes list back to the last commit. */
export async function discardFileChanges(input: SelectedFileInput): Promise<void> {
  const codes = await readStatusCodes(input);
  if (codes.length === 0) {
    throw refuse(`"${input.file}" has no changes to discard.`, 'GIT_FILE_NOT_CHANGED');
  }

  const code = codes.find((candidate) => candidate !== UNTRACKED);
  if (!code) {
    await removeUntracked(input);
    return;
  }

  if (code.includes('U') || code === 'AA' || code === 'DD') {
    // Restoring would settle the conflict with our side and drop the other one.
    throw refuse(`"${input.file}" has a merge conflict. Resolve it before discarding changes.`, 'GIT_FILE_CONFLICTED');
  }

  if (codes.includes(UNTRACKED)) {
    // Deleted in the index, but on disk with content that no commit has.
    throw refuse(`"${input.file}" was deleted and created again. Untick it first, then discard its changes.`, 'GIT_FILE_RECREATED');
  }

  // Only for a missing or replaced file; a changed submodule is a folder too, but `M`.
  if (/[DT]/.test(code) && await isPlaceTaken(input)) {
    throw refuse(`Something new has taken the place of "${input.file}". Move it before discarding changes.`, 'GIT_FILE_PLACE_TAKEN');
  }

  if (!code.includes('A')) {
    // Both the index and the file: a staged change survives a restore of the file alone.
    await runGitOnFile(input, ['restore', '--source=HEAD', '--staged', '--worktree']);
  } else if (code.includes('D')) {
    // A new file deleted from disk: the staged version is the only copy left.
    await runGitOnFile(input, ['restore']);
  } else {
    // A new file is only unstaged, since no commit could bring it back.
    await runGitOnFile(input, ['reset', 'HEAD']);
  }
}
