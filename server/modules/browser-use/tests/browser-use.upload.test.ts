import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';
import { closeConnection, initializeDatabase, projectsDb } from '@/modules/database/index.js';

// File validation runs before the session lookup, so these cases need no browser runtime.
const upload = (paths: string[]) => browserUseService.agentUploadFiles('missing-session', { paths });

// Whether agent tools are enabled depends on saved settings, so either message proves the files passed validation.
const ACCEPTED = /disabled|session not found/i;
const REFUSED = /only files of a registered project/i;

type UploadFixture = { home: string; project: string; outside: string; databasePath: string };

/** Runs one test with its own home, database and one registered project. */
async function withUploadFixture(runTest: (fixture: UploadFixture) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'browser-upload-')));
  const fixture = {
    home: path.join(root, 'home'),
    project: path.join(root, 'project'),
    outside: path.join(root, 'outside'),
    databasePath: path.join(root, 'home', '.cloudcli', 'auth.db'),
  };
  for (const directory of [path.join(fixture.home, '.cloudcli', 'assets'), fixture.project, fixture.outside]) {
    await mkdir(directory, { recursive: true });
  }
  const homedir = mock.method(os, 'homedir', () => fixture.home);
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = fixture.databasePath;
  try {
    await initializeDatabase();
    projectsDb.createProjectPath(fixture.project);
    await runTest(fixture);
  } finally {
    closeConnection();
    homedir.mock.restore();
    if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDatabasePath;
    await rm(root, { recursive: true, force: true });
  }
}

test('upload rejects empty and oversized lists, relative paths, missing files and directories', async () => {
  await withUploadFixture(async ({ project }) => {
    await mkdir(path.join(project, 'folder'));
    await assert.rejects(upload([]), /at least one file/i);
    await assert.rejects(upload(Array.from({ length: 11 }, () => path.join(project, 'a'))), /at most 10/i);
    await assert.rejects(upload(['banner.png']), /must be absolute/i);
    await assert.rejects(upload([path.join(project, 'nope.png')]), REFUSED);
    // Windows cannot open a folder as a file, so there it is refused before the type check.
    await assert.rejects(upload([path.join(project, 'folder')]), /not a regular file|only files of a registered project/i);
  });
});

test('upload accepts project files and chat attachments and then fails on the unknown session', async () => {
  await withUploadFixture(async ({ home, project }) => {
    const projectFile = path.join(project, 'icon.png');
    const attachment = path.join(home, '.cloudcli', 'assets', 'note.txt');
    await writeFile(projectFile, 'x');
    await writeFile(attachment, 'x');
    await assert.rejects(upload([projectFile, attachment]), ACCEPTED);
  });
});

test('upload refuses files outside the registered projects', { skip: process.platform === 'win32' }, async () => {
  await withUploadFixture(async ({ project, outside }) => {
    const secret = path.join(outside, 'id_rsa');
    await writeFile(secret, 'secret');
    await symlink(secret, path.join(project, 'linked'));
    await symlink(outside, path.join(project, 'linked-dir'));
    await mkdir(`${project}-other`);
    await writeFile(path.join(`${project}-other`, 'a.txt'), 'a');

    for (const refused of [
      secret,
      path.join(project, 'linked'),
      path.join(project, 'linked-dir', 'id_rsa'),
      path.join(project, '..', 'outside', 'id_rsa'),
      path.join(`${project}-other`, 'a.txt'),
    ]) {
      await assert.rejects(upload([refused]), REFUSED, refused);
    }
  });
});

test('upload refuses the server data even when a project contains it', { skip: process.platform === 'win32' }, async () => {
  await withUploadFixture(async ({ home, project, databasePath }) => {
    projectsDb.createProjectPath(home);
    const serverFile = path.join(home, '.cloudcli', 'local-server.json');
    await writeFile(serverFile, '{}');
    const hardLink = path.join(project, 'data.bin');
    await link(databasePath, hardLink);

    const attachmentLink = path.join(home, '.cloudcli', 'assets', 'data.bin');
    await link(databasePath, attachmentLink);

    for (const refused of [serverFile, databasePath, hardLink, attachmentLink]) {
      await assert.rejects(upload([refused]), REFUSED, refused);
    }
  });
});

test('a project that contains the home directory opens nothing for upload', { skip: process.platform === 'win32' }, async () => {
  await withUploadFixture(async ({ home }) => {
    const sshKey = path.join(home, '.ssh', 'id_rsa');
    await mkdir(path.dirname(sshKey), { recursive: true });
    await writeFile(sshKey, 'secret');
    const homeProject = path.join(home, 'work');
    await mkdir(homeProject);
    await writeFile(path.join(homeProject, 'banner.png'), 'x');

    projectsDb.createProjectPath(home);
    projectsDb.createProjectPath(path.dirname(home));
    await assert.rejects(upload([sshKey]), REFUSED);
    await assert.rejects(upload([path.join(homeProject, 'banner.png')]), REFUSED);

    // A project inside the home directory is still a project.
    projectsDb.createProjectPath(homeProject);
    await assert.rejects(upload([path.join(homeProject, 'banner.png')]), ACCEPTED);
  });
});

test('upload refuses a database kept inside the attachment store', { skip: process.platform === 'win32' }, async () => {
  await withUploadFixture(async ({ home }) => {
    const databasePath = path.join(home, '.cloudcli', 'assets', 'auth.db');
    await writeFile(databasePath, 'x');
    process.env.DATABASE_PATH = databasePath;
    await assert.rejects(upload([databasePath]), REFUSED);
  });
});

test('upload refuses a FIFO without waiting for a writer', { skip: process.platform === 'win32' }, async () => {
  await withUploadFixture(async ({ project }) => {
    const fifo = path.join(project, 'pipe');
    execFileSync('mkfifo', [fifo]);
    await assert.rejects(upload([fifo]), /not a regular file/i);
  });
});
