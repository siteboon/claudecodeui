import os from 'node:os';
import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/types.js';
import {
  addUniqueProviderSkillSource,
  findTopmostGitRoot,
} from '@/shared/utils.js';

/**
 * Skill folders Kilo reads inside a project, from its workspace up to the
 * topmost git root. `.kilocode` is the legacy folder of installs that started
 * under the old name; `.claude` and `.agents` are the shared libraries Kilo
 * reads so users can reuse the same skills across compatible coding agents.
 */
const KILO_PROJECT_SKILL_DIRS = [
  ['.kilo', 'skills'],
  ['.kilo', 'skill'],
  ['.kilocode', 'skills'],
  ['.claude', 'skills'],
  ['.agents', 'skills'],
];

/** Skill folders Kilo reads for the signed-in user, again including the shared Claude and Agents libraries. */
const KILO_USER_SKILL_DIRS = [
  ['.config', 'kilo', 'skills'],
  ['.claude', 'skills'],
  ['.agents', 'skills'],
];

/**
 * Kilo skills facet: discovers project and user skill folders Kilo reads.
 * Used by the Kilo provider wrapper (`kilo.provider.ts`), through which the
 * skills settings UI lists Kilo's skills.
 */
export class KiloSkillsProvider extends SkillsProvider {
  constructor() {
    super('kilo');
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();
    const repoRoot = await findTopmostGitRoot(workspacePath);

    for (const projectRoot of this.getProjectSearchRoots(workspacePath, repoRoot)) {
      for (const skillDir of KILO_PROJECT_SKILL_DIRS) {
        addUniqueProviderSkillSource(sources, seenRootDirs, {
          scope: 'project',
          rootDir: path.join(projectRoot, ...skillDir),
          commandPrefix: '/',
        });
      }
    }

    for (const skillDir of KILO_USER_SKILL_DIRS) {
      addUniqueProviderSkillSource(sources, seenRootDirs, {
        scope: 'user',
        rootDir: path.join(os.homedir(), ...skillDir),
        commandPrefix: '/',
      });
    }

    return sources;
  }

  private getProjectSearchRoots(workspacePath: string, repoRoot: string | null): string[] {
    const roots: string[] = [];
    const normalizedWorkspacePath = path.resolve(workspacePath);
    const normalizedRepoRoot = repoRoot ? path.resolve(repoRoot) : null;
    let currentPath = normalizedWorkspacePath;

    while (true) {
      roots.push(currentPath);
      if (!normalizedRepoRoot || currentPath === normalizedRepoRoot) {
        break;
      }

      const parentPath = path.dirname(currentPath);
      if (parentPath === currentPath) {
        break;
      }

      currentPath = parentPath;
    }

    return roots;
  }
}
