import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { detectTaskMasterFolder, getProjectTaskMasterById } from '@/modules/projects/services/projects-has-taskmaster.service.js';
import { generateDisplayName } from '@/modules/projects/services/projects-with-sessions-fetch.service.js';

async function createProject(context: TestContext): Promise<string> {
  const base = await mkdtemp(path.join(os.tmpdir(), 'repository-files-'));
  context.after(() => rm(base, { recursive: true, force: true }));
  const projectPath = path.join(base, 'project');
  await mkdir(path.join(projectPath, '.taskmaster', 'tasks'), { recursive: true });
  return projectPath;
}

test('a repository file that is not a regular file does not hold a filesystem thread', {
  skip: process.platform === 'win32',
  // Without the fix the reads never settle; fail instead of hanging.
  timeout: 15_000,
}, async (context) => {
  const projectPath = await createProject(context);
  execFileSync('mkfifo', [path.join(projectPath, 'pipe')]);
  await symlink('../../pipe', path.join(projectPath, '.taskmaster', 'tasks', 'tasks.json'));
  await symlink('pipe', path.join(projectPath, 'package.json'));

  // More reads than the filesystem pool has threads.
  await Promise.all(Array.from({ length: 6 }, async () => {
    const result = await getProjectTaskMasterById('project-1', {
      resolveProjectPathById: () => projectPath,
      detectTaskMasterFolder,
    });
    assert.ok(result);
    assert.equal(result.taskmaster.hasTaskmaster, true);
    assert.deepEqual(result.taskmaster.metadata, { error: 'Failed to parse tasks.json' });
    assert.equal(await generateDisplayName('project', projectPath), 'project');
  }));
});
