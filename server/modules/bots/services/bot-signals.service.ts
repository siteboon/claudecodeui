import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { projectsDb } from '@/modules/database/index.js';

const execute = promisify(execFile);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await execute('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args,
  ], { cwd, timeout: 5000, maxBuffer: 512 * 1024, windowsHide: true });
  return stdout.trimEnd();
}

/** Collect bounded metadata for bot checks. Never send file contents, diffs or commit messages. */
export async function collectBotSignals(home: string, projectIds: string[], look: boolean) {
  const observations: string[] = [];
  const keys: string[] = [];
  const heads: Record<string, string> = {};
  for (const id of projectIds.slice(0, 100)) {
    const project = projectsDb.getProjectById(id);
    if (!project || project.isArchived) continue;
    const cwd = project.project_path;
    const name = (project.custom_project_name || path.basename(cwd)).slice(0, 80);
    try {
      const head = await git(cwd, 'rev-parse', '--verify', 'HEAD');
      if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error('Invalid revision');
      heads[id] = head;
      const status = look ? await git(cwd, 'status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all') : '';
      const count = status ? status.split('\n').length : 0;
      keys.push(digest(JSON.stringify([id, head, status])));
      observations.push(`${name} · ${head.slice(0, 8)}` + (look ? ` · ${count} changed tracked files` : ''));
    } catch {
      observations.push(`${name} · Git status unavailable`);
    }
  }
  if (look) {
    const tasks = await lstat(path.join(home, 'TASKS.md')).catch(() => null);
    if (tasks?.isFile() && tasks.nlink === 1) {
      keys.push(String(tasks.mtimeMs));
      observations.push(`TASKS.md · updated ${tasks.mtime.toISOString()}`);
    }
  }
  return { heads, available: keys.length > 0, fingerprint: digest(JSON.stringify(keys)), summary: observations.join('\n').slice(0, 3500) };
}
