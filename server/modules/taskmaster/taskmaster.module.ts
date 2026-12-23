import fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import os from 'node:os';

import spawn from 'cross-spawn';

import { projectsDb } from '@/modules/database/index.js';

import { createTaskmasterCliService } from './taskmaster-cli.service.js';
import { createTaskmasterRouter } from './taskmaster.routes.js';
import { createTaskmasterService } from './taskmaster.service.js';

const taskmasterService = createTaskmasterService({
  readTextFile: (filePath) => fsPromises.readFile(filePath, 'utf8'),
  getHomeDirectory: os.homedir,
});

/** A regular file this process may run; Windows has no execute bit to check. */
function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const taskmasterCli = createTaskmasterCliService({
  environment: process.env,
  platform: process.platform,
  getHomeDirectory: os.homedir,
  isExecutableFile,
});

/** Used by the server entrypoint to mount authenticated TaskMaster endpoints. */
export const taskmasterRoutes = createTaskmasterRouter({
  fileSystem: fs,
  fileSystemPromises: fsPromises,
  spawnProcess: spawn,
  taskmasterCli,
  resolveProjectPathById: (projectId) => projectsDb.getProjectPathById(projectId),
  // Archived projects stay on disk, and their programs on PATH.
  listProjectPaths: () => [...projectsDb.getProjectPaths(), ...projectsDb.getArchivedProjectPaths()]
    .map((project) => project.project_path),
  taskmasterService,
});
