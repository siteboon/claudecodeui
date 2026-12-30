import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { AnyRecord, McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/index.js';
import {
  AppError,
  listFoldersUpToGitRoot,
  readJsonConfig,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
  writeJsonConfig,
} from '@/shared/index.js';

/** The entry fields the MCP form edits. Everything else in an entry belongs to the CLI (`disabled`, tool lists, ...). */
const EDITED_FIELDS = new Set(['command', 'args', 'env', 'cwd', 'serverUrl', 'url', 'headers']);

const resolveConfigPath = (scope: McpScope, workspacePath: string): string => scope === 'user'
  ? path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json')
  : path.join(workspacePath, '.agents', 'mcp_config.json');

/** The CLI creates its user-level file empty on first start, which is no JSON yet. */
const readConfig = async (filePath: string): Promise<Record<string, unknown>> => {
  const file = await stat(filePath).catch(() => null);
  return file?.size === 0 ? {} : readJsonConfig(filePath);
};

const toNameValuePairs = (record: Record<string, string> | undefined) => (
  Object.entries(record ?? {}).map(([name, value]) => ({ name, value }))
);

/**
 * Used by AntigravityProvider to list and edit the MCP servers in Antigravity's
 * own config files, and by the runtime to hand a chat its project's servers.
 */
export class AntigravityMcpProvider extends McpProvider {
  constructor() {
    super('antigravity', ['user', 'project'], ['stdio', 'http']);
  }

  /**
   * The project's servers in the shape `session/new` takes. `agy acp` starts
   * those of the user-level file by itself but not the project's, which a
   * headless run does start: the ones of the workspace and of the folders above
   * it, up to the repository. A server's own `cwd` and tool lists have no
   * counterpart in ACP; it starts in the workspace and its tools ask first.
   */
  async listAcpProjectServers(workspacePath: string): Promise<AnyRecord[]> {
    // By name; null is a server that was switched off.
    const servers = new Map<string, AnyRecord | null>();
    for (const folder of await listFoldersUpToGitRoot(workspacePath)) {
      let stored: Record<string, unknown>;
      try {
        stored = await this.readScopedServers('project', folder);
      } catch (error) {
        // A chat must start although a file in the repository cannot be read.
        console.warn('[Antigravity] Skipped an unreadable project MCP config:', error instanceof Error ? error.name : 'UnknownError');
        continue;
      }
      for (const [name, entry] of Object.entries(stored)) {
        // The file nearest to the workspace decides. It can switch a server off
        // by name alone, and that hides the same server of a folder above it.
        if (servers.has(name)) continue;
        if (readObjectRecord(entry)?.disabled === true) {
          servers.set(name, null);
          continue;
        }
        const server = this.normalizeServerConfig('project', name, entry);
        if (!server) continue;
        servers.set(name, server.transport === 'http'
          ? { type: 'http', name, url: server.url, headers: toNameValuePairs(server.headers) }
          : { name, command: server.command, args: server.args ?? [], env: toNameValuePairs(server.env) });
      }
    }
    return [...servers.values()].filter((server): server is AnyRecord => server !== null);
  }

  protected async readScopedServers(scope: McpScope, workspacePath: string): Promise<Record<string, unknown>> {
    const config = await readConfig(resolveConfigPath(scope, workspacePath));
    return readObjectRecord(config.mcpServers) ?? {};
  }

  /**
   * An edit replaces the whole entry, so the fields the form does not know are
   * carried over from the file: otherwise saving a server that was switched
   * off in Antigravity would switch it on again.
   */
  protected async writeScopedServers(
    scope: McpScope,
    workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    const filePath = resolveConfigPath(scope, workspacePath);
    const config = await readConfig(filePath);
    const storedServers = readObjectRecord(config.mcpServers) ?? {};
    config.mcpServers = Object.fromEntries(Object.entries(servers).map(([name, server]) => {
      const stored = readObjectRecord(storedServers[name]) ?? {};
      const edited = readObjectRecord(server) ?? {};
      const cliFields = Object.entries(stored).filter(([field]) => !EDITED_FIELDS.has(field));
      // The form has no working-directory field, so an edit that names none
      // leaves the one in the file with its command.
      const keepsCwd = edited.command !== undefined && edited.cwd === undefined && stored.cwd !== undefined;
      return [name, { ...Object.fromEntries(cliFields), ...edited, ...(keepsCwd ? { cwd: stored.cwd } : {}) }];
    }));
    await writeJsonConfig(filePath, config);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', {
          code: 'MCP_COMMAND_REQUIRED',
          statusCode: 400,
        });
      }
      return { command: input.command, args: input.args ?? [], env: input.env ?? {}, cwd: input.cwd };
    }

    if (!input.url?.trim()) {
      throw new AppError('url is required for http MCP servers.', {
        code: 'MCP_URL_REQUIRED',
        statusCode: 400,
      });
    }
    return { serverUrl: input.url, headers: input.headers ?? {} };
  }

  protected normalizeServerConfig(
    scope: McpScope,
    name: string,
    rawConfig: unknown,
  ): ProviderMcpServer | null {
    const config = readObjectRecord(rawConfig);
    const command = readOptionalString(config?.command);
    if (command) {
      return {
        provider: 'antigravity',
        name,
        scope,
        transport: 'stdio',
        command,
        args: readStringArray(config?.args),
        env: readStringRecord(config?.env),
        cwd: readOptionalString(config?.cwd),
      };
    }

    // The CLI writes `serverUrl` and also reads `url`.
    const url = readOptionalString(config?.serverUrl) ?? readOptionalString(config?.url);
    return url
      ? { provider: 'antigravity', name, scope, transport: 'http', url, headers: readStringRecord(config?.headers) }
      : null;
  }
}
