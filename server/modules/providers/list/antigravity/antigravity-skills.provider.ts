import os from 'node:os';
import path from 'node:path';

import { runAntigravityCommand } from '@/modules/providers/list/antigravity/antigravity-cli.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillSource } from '@/shared/index.js';
import {
  addUniqueProviderSkillSource,
  getAntigravityDataDir,
  listFoldersUpToGitRoot,
  readObjectRecord,
  readOptionalString,
} from '@/shared/index.js';

const PLUGIN_LIST_TIMEOUT_MS = 5000;
/** The CLI accepts each of these names for a project's customization folder. */
const PROJECT_CUSTOMIZATION_DIRS = ['.agents', '.agent', '_agents', '_agent'];

/** Used by AntigravityProvider to tell the shared skill service where Antigravity looks for skills. */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() {
    super('antigravity');
  }

  /** Returns the skill folders of enabled plugins, the workspace with the folders above it, and the user. */
  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources = await this.listPluginSources(workspacePath);
    const seenRootDirs = new Set<string>();
    for (const folder of await listFoldersUpToGitRoot(workspacePath)) {
      for (const customizationDir of PROJECT_CUSTOMIZATION_DIRS) {
        addUniqueProviderSkillSource(sources, seenRootDirs, {
          scope: 'project', rootDir: path.join(folder, customizationDir, 'skills'), commandPrefix: '/',
        });
      }
    }
    for (const rootDir of [
      path.join(os.homedir(), '.gemini', 'config', 'skills'),
      path.join(os.homedir(), '.gemini', 'skills'),
      path.join(getAntigravityDataDir(), 'skills'),
      path.join(os.homedir(), '.agents', 'skills'),
    ]) {
      addUniqueProviderSkillSource(sources, seenRootDirs, { scope: 'user', rootDir, commandPrefix: '/' });
    }
    return sources;
  }

  /** Returns the user-level root used by global skill installation. */
  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return { scope: 'user', rootDir: path.join(getAntigravityDataDir(), 'skills'), commandPrefix: '/' };
  }

  /**
   * Asks the CLI which plugins are enabled: a plugin's folder stays behind when
   * it is switched off. A CLI that does not know the command, or answers with
   * something else, simply adds no plugin skills.
   */
  private async listPluginSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const { exitCode, stdout } = await runAntigravityCommand(['plugin', 'list', '--json'], {
      timeoutMs: PLUGIN_LIST_TIMEOUT_MS,
      cwd: workspacePath,
    });
    let plugins: unknown;
    try {
      plugins = exitCode === 0 ? JSON.parse(stdout) : [];
    } catch {
      return [];
    }
    return (Array.isArray(plugins) ? plugins : []).flatMap((entry): ProviderSkillSource[] => {
      const plugin = readObjectRecord(entry);
      const pluginDir = readOptionalString(plugin?.path);
      const name = readOptionalString(plugin?.name);
      if (plugin?.enabled !== true || !name || !pluginDir || !path.isAbsolute(pluginDir)) {
        return [];
      }
      return [{
        scope: 'plugin',
        rootDir: path.join(pluginDir, 'skills'),
        commandPrefix: '/',
        recursive: true,
        pluginName: name,
        pluginId: name,
      }];
    });
  }
}
