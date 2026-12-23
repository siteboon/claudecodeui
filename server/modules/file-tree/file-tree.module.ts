import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import mime from 'mime-types';
import multer from 'multer';

import { projectsDb } from '@/modules/database/index.js';
import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import type {
  FileTreeFileManager,
  FileTreeFileSystem,
  FileTreeLogger,
  FileTreeProjectGateway,
  FileTreeWorkspaceGateway,
} from '@/shared/types.js';
import {
  WORKSPACES_ROOT,
  readUploadMaxFileSizeMegabytes,
  resolveReadOnlyRootPath,
  validateWorkspacePath,
} from '@/shared/utils.js';

const BYTES_PER_MEGABYTE = 1024 * 1024;
const MAXIMUM_UPLOAD_FILE_COUNT = 20;

// Read once at startup from `UPLOAD_MAX_FILE_SIZE_MB` (200 MB unless set); it feeds
// both multer's byte limit and the router's 400 message and `/upload-limits` reply.
const uploadSizeLimit = readUploadMaxFileSizeMegabytes(process.env);
if (uploadSizeLimit.warning) {
  console.warn(uploadSizeLimit.warning);
}
const maximumUploadSizeMegabytes = uploadSizeLimit.megabytes;

function readFileSystemConcurrency(): number {
  const configuredConcurrency = Number.parseInt(process.env.FS_CONCURRENCY ?? '', 10);
  return Number.isFinite(configuredConcurrency) && configuredConcurrency > 0
    ? configuredConcurrency
    : 64;
}

/**
 * Production filesystem adapter owned by the File Tree composition root.
 * Application services receive this complete capability explicitly and never
 * import Node's mutable filesystem APIs themselves.
 */
const fileTreeFileSystem: FileTreeFileSystem = {
  access: (candidatePath) => fsPromises.access(candidatePath),
  stat: (candidatePath) => fsPromises.stat(candidatePath),
  lstat: (candidatePath) => fsPromises.lstat(candidatePath),
  // `opendir` streams entries in batches and the handle is closed by the
  // iterator protocol, including when the caller stops early at the entry cap.
  openDirectory: async function* (directoryPath) {
    yield* await fsPromises.opendir(directoryPath);
  },
  realpath: (candidatePath) => fsPromises.realpath(candidatePath),
  readTextFile: (filePath) => fsPromises.readFile(filePath, 'utf8'),
  writeTextFile: (filePath, content) => fsPromises.writeFile(filePath, content, 'utf8'),
  async makeDirectory(directoryPath, recursive) {
    await fsPromises.mkdir(directoryPath, { recursive });
  },
  rename: (oldPath, newPath) => fsPromises.rename(oldPath, newPath),
  async removeDirectory(directoryPath) {
    await fsPromises.rm(directoryPath, { recursive: true, force: true });
  },
  unlink: (filePath) => fsPromises.unlink(filePath),
  copyFile: (sourcePath, destinationPath) => fsPromises.copyFile(sourcePath, destinationPath),
  createReadStream: (filePath) => fs.createReadStream(filePath),
};

/**
 * How long a launcher that keeps running may hold the reveal request.
 *
 * `xdg-open` may hand the directory to a handler in the foreground and stay
 * alive until that file manager closes, and `open` can outlive the request the
 * same way. A launcher still running after this grace period ends the request
 * as an unconfirmed launch: the viewer must not stay disabled, but elapsed time
 * alone does not prove that anything opened, so it is not reported as success.
 * A launcher that fails exits before it.
 */
const FILE_MANAGER_LAUNCH_GRACE_MS = 1500;

/**
 * Production file-manager adapter owned by the File Tree composition root.
 *
 * Reads and writes stay inside the module's services; only the platform shell
 * command lives here. `explorer.exe` reports a non-zero exit status even when it
 * succeeded, so Windows resolves as soon as the process spawns and only a spawn
 * failure is an error. The other platforms report a clean exit, which is a
 * confirmed launch; a launcher that is still running after the grace period
 * settles as unconfirmed instead of a success.
 */
const fileTreeFileManager: FileTreeFileManager = {
  reveal: (targetPath) => new Promise((resolve, reject) => {
    const [command, args] = process.platform === 'win32'
      // `/select,` and the path stay separate arguments: Node quotes a path
      // containing spaces, which is the form Explorer documents.
      ? ['explorer.exe', ['/select,', targetPath]]
      : process.platform === 'darwin'
        ? ['open', ['-R', targetPath]]
        // No cross-desktop "select this file" command exists on Linux, so the
        // containing directory is opened instead.
        : ['xdg-open', [path.dirname(targetPath)]];

    const child = spawn(command, args, { detached: true, stdio: 'ignore' });

    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    const settle = (error: Error | null, confirmed: boolean) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      child.unref();
      if (error) {
        reject(error);
        return;
      }
      resolve({ confirmed });
    };

    // A launcher that cannot start at all reports the failure here.
    child.once('error', (error) => settle(error, false));

    if (process.platform === 'win32') {
      child.once('spawn', () => settle(null, true));
      return;
    }

    // A launcher that has not exited by now may already be showing the file
    // manager, so the wait ends; it has not reported back, so it is unconfirmed.
    deadline = setTimeout(() => settle(null, false), FILE_MANAGER_LAUNCH_GRACE_MS);

    child.once('exit', (exitCode) => {
      if (exitCode === 0) {
        settle(null, true);
        return;
      }
      settle(new Error(`${command} exited with code ${exitCode ?? 'unknown'}`), false);
    });
  }),
};

/**
 * Database boundary used only by File Tree production composition.
 * The Database module is consumed through its barrel; services and routes see
 * only the narrow project-path lookup contract.
 */
const fileTreeProjects: FileTreeProjectGateway = {
  getProjectPathById: (projectId) => projectsDb.getProjectPathById(projectId),
};

/**
 * Workspace-policy boundary used only by File Tree production composition.
 * Keeping both the configured root and symlink-aware validator together makes
 * the path policy explicit for every service instance.
 */
const fileTreeWorkspace: FileTreeWorkspaceGateway = {
  rootPath: WORKSPACES_ROOT,
  validatePath: (candidatePath) => validateWorkspacePath(candidatePath),
  resolveReadOnlyRootPath: (candidatePath) => resolveReadOnlyRootPath(candidatePath),
};

const fileTreeLogger: FileTreeLogger = {
  error: (message, error) => console.error(message, error),
};

const fileTreeServices = createFileTreeService({
  fileSystem: fileTreeFileSystem,
  projects: fileTreeProjects,
  workspace: fileTreeWorkspace,
  resolveMimeType: (filePath) => mime.lookup(filePath) || 'application/octet-stream',
  fileSystemConcurrency: readFileSystemConcurrency(),
  fileManager: fileTreeFileManager,
  logger: fileTreeLogger,
});

const fileUploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (_request, _file, callback) => {
      callback(null, `cloudcli-file-upload-${randomUUID()}`);
    },
  }),
  limits: {
    fileSize: maximumUploadSizeMegabytes * BYTES_PER_MEGABYTE,
    files: MAXIMUM_UPLOAD_FILE_COUNT,
  },
}).array('files', MAXIMUM_UPLOAD_FILE_COUNT);

/**
 * File Tree router used by the server entrypoint to mount the authenticated
 * browsing, editing, file-management, and upload API under `/api/file-tree`.
 */
export const fileTreeRoutes = createFileTreeRouter(
  fileTreeServices,
  fileUploadMiddleware,
  {
    maximumFileSizeMegabytes: maximumUploadSizeMegabytes,
    maximumFileCount: MAXIMUM_UPLOAD_FILE_COUNT,
  },
  fileTreeLogger,
);
