import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/index.js';
import {
  AppError,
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

/** Used by AntigravityProvider to list and edit the MCP servers in Antigravity's own config files. */
export class AntigravityMcpProvider extends McpProvider {
  constructor() {
    super('antigravity', ['user', 'project'], ['stdio', 'http']);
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
      const cliFields = Object.entries(readObjectRecord(storedServers[name]) ?? {})
        .filter(([field]) => !EDITED_FIELDS.has(field));
      return [name, { ...Object.fromEntries(cliFields), ...readObjectRecord(server) }];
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
