import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import {
  AppError,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
} from '@/shared/utils.js';

import { getKiloConfigDirs, sanitizeKiloJsonc } from './kilo-config.js';

type KiloConfigPath = {
  filePath: string;
  exists: boolean;
};

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
};

const readKiloConfig = async (filePath: string): Promise<Record<string, unknown>> => {
  try {
    const content = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(sanitizeKiloJsonc(content)) as unknown;
    return readObjectRecord(parsed) ?? {};
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {};
    }

    throw error;
  }
};

const writeKiloConfig = async (filePath: string, data: Record<string, unknown>): Promise<void> => {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
};

/**
 * Config file names of the global directory, in Kilo's own load order: its
 * primary `kilo.json[c]` first, then the OpenCode-style names it still reads
 * (Kilo is an OpenCode fork, and installs migrated from it may only hold the
 * legacy file).
 */
const USER_CONFIG_FILE_NAMES = ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc'];

/** Config file names of a project directory: only Kilo's own. */
const PROJECT_CONFIG_FILE_NAMES = ['kilo.json', 'kilo.jsonc'];

/** Project directories that may hold a `kilo.json[c]`, in Kilo's own order. */
const PROJECT_CONFIG_ROOTS = ['', '.kilo'];

/**
 * Resolves the one config file a scope's MCP servers are managed in: the first
 * existing candidate in Kilo's own order, or the primary `kilo.json` of the
 * scope's first directory when nothing exists yet, so a fresh install writes
 * Kilo's own name and a legacy file is still found, edited and cleaned up
 * instead of being shadowed by a second file.
 */
const resolveKiloConfigPath = async (scope: McpScope, workspacePath: string): Promise<KiloConfigPath> => {
  const isUser = scope === 'user';
  // The user roots are the directories Kilo itself loads global config from
  // (`XDG_CONFIG_HOME` first, then `KILO_CONFIG_DIR`); reading or writing a
  // hard-coded `~/.config/kilo` would manage a file Kilo never reads when
  // either variable is set. Kilo loads only the OpenCode-style names from the
  // extra directory, which is exactly `USER_CONFIG_FILE_NAMES`, so one file
  // list still serves every user root.
  const roots = isUser
    ? getKiloConfigDirs()
    : PROJECT_CONFIG_ROOTS.map((projectRoot) => path.join(workspacePath, projectRoot));
  const fileNames = isUser ? USER_CONFIG_FILE_NAMES : PROJECT_CONFIG_FILE_NAMES;

  for (const root of roots) {
    for (const fileName of fileNames) {
      const filePath = path.join(root, fileName);
      if (await fileExists(filePath)) {
        return { filePath, exists: true };
      }
    }
  }

  return { filePath: path.join(roots[0], fileNames[0]), exists: false };
};

/**
 * Kilo MCP facet: reads and writes the `mcp` block of the user and project
 * `kilo.json[c]` config files (plus the OpenCode-style names Kilo still
 * reads). Used by the Kilo provider wrapper (`kilo.provider.ts`), through
 * which the MCP settings UI manages Kilo servers.
 */
export class KiloMcpProvider extends McpProvider {
  constructor() {
    super('kilo', ['user', 'project'], ['stdio', 'http']);
  }

  protected async readScopedServers(scope: McpScope, workspacePath: string): Promise<Record<string, unknown>> {
    const { filePath } = await resolveKiloConfigPath(scope, workspacePath);
    const config = await readKiloConfig(filePath);
    return readObjectRecord(config.mcp) ?? {};
  }

  protected async writeScopedServers(
    scope: McpScope,
    workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    const { filePath } = await resolveKiloConfigPath(scope, workspacePath);
    const config = await readKiloConfig(filePath);
    config.mcp = servers;
    await writeKiloConfig(filePath, config);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', {
          code: 'MCP_COMMAND_REQUIRED',
          statusCode: 400,
        });
      }

      return {
        type: 'local',
        command: [input.command, ...(input.args ?? [])],
        enabled: true,
        environment: input.env ?? {},
      };
    }

    if (!input.url?.trim()) {
      throw new AppError('url is required for http MCP servers.', {
        code: 'MCP_URL_REQUIRED',
        statusCode: 400,
      });
    }

    return {
      type: 'remote',
      url: input.url,
      enabled: true,
      headers: input.headers ?? {},
    };
  }

  protected normalizeServerConfig(
    scope: McpScope,
    name: string,
    rawConfig: unknown,
  ): ProviderMcpServer | null {
    const config = readObjectRecord(rawConfig);
    if (!config) {
      return null;
    }

    if (config.type === 'local' || config.command !== undefined) {
      const commandParts = typeof config.command === 'string'
        ? [config.command, ...(readStringArray(config.args) ?? [])]
        : readStringArray(config.command);
      const command = commandParts?.[0];
      if (!command) {
        return null;
      }

      return {
        provider: 'kilo',
        name,
        scope,
        transport: 'stdio',
        command,
        args: commandParts.slice(1),
        env: readStringRecord(config.environment) ?? readStringRecord(config.env),
      };
    }

    if (config.type === 'remote' || typeof config.url === 'string') {
      const url = readOptionalString(config.url);
      if (!url) {
        return null;
      }

      return {
        provider: 'kilo',
        name,
        scope,
        transport: 'http',
        url,
        headers: readStringRecord(config.headers),
      };
    }

    return null;
  }
}
