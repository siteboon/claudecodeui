import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import crossSpawn from 'cross-spawn';

import { resolveAgyBinary } from '@/modules/providers/list/antigravity/antigravity-runtime.provider.js';
import {
  McpProvider,
  normalizeServerName,
  resolveWorkspacePath,
} from '@/modules/providers/shared/mcp/mcp.provider.js';
import type {
  McpScope,
  McpTransport,
  ProviderMcpServer,
  UpsertProviderMcpServerInput,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const PROVIDER = 'antigravity';
const CLI_TIMEOUT_MS = 20_000;

const SUPPORTED_SCOPES: McpScope[] = ['user'];
const SUPPORTED_TRANSPORTS: McpTransport[] = ['stdio', 'http'];

/** Path to agy's structured MCP config file (`~/.gemini/config/mcp_config.json`). */
export function getAntigravityMcpConfigPath(): string {
  return process.env.ANTIGRAVITY_MCP_CONFIG_PATH?.trim()
    || path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
}

/**
 * Splits a CLI command line into tokens while respecting single/double quotes
 * and backslash escapes. Used only as a fallback when `mcp_config.json` is
 * unavailable and we must parse `agy mcp list` table output.
 */
export function splitCommandTokens(input: string): string[] {
  const trimmed = input.trim();
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length && (trimmed[i + 1] === '"' || trimmed[i + 1] === '\\')) {
        current += trimmed[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < trimmed.length && /[\s"'\\]/.test(trimmed[i + 1])) {
      current += trimmed[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function readStringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Reads structured MCP server definitions from agy's `mcp_config.json`,
 * preserving exact argument boundaries (including spaces in paths/args),
 * environment variables, and HTTP headers. Returns null when the file does not
 * exist or is not valid JSON so callers can fall back to `agy mcp list`.
 */
async function readStructuredConfigServers(): Promise<Record<string, ProviderMcpServer> | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(getAntigravityMcpConfigPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const mcpServers = (parsed as Record<string, unknown>).mcpServers;
  if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
    return {};
  }

  const servers: Record<string, ProviderMcpServer> = {};
  for (const [name, rawEntry] of Object.entries(mcpServers as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    const url = typeof entry.serverUrl === 'string' && entry.serverUrl.trim()
      ? entry.serverUrl.trim()
      : (typeof entry.url === 'string' && entry.url.trim() ? entry.url.trim() : undefined);

    if (url) {
      servers[name] = {
        provider: PROVIDER,
        name,
        scope: 'user',
        transport: 'http',
        url,
        headers: readStringMap(entry.headers),
      };
      continue;
    }

    const command = typeof entry.command === 'string' && entry.command.trim()
      ? entry.command.trim()
      : undefined;
    if (!command) {
      continue;
    }

    const args = Array.isArray(entry.args)
      ? entry.args.filter((item): item is string => typeof item === 'string')
      : [];

    servers[name] = {
      provider: PROVIDER,
      name,
      scope: 'user',
      transport: 'stdio',
      command,
      args,
      env: readStringMap(entry.env),
    };
  }

  return servers;
}

/**
 * MCP adapter for Antigravity.
 *
 * agy owns its MCP configuration through `agy mcp add|remove|list|enable|disable`
 * and does not document a file this app could edit safely, so every operation
 * goes through that CLI. `list` prints a fixed-width table:
 *
 *   NAME        TYPE   STATUS   COMMAND/URL
 *   probe-test  stdio  enabled  npx -y @modelcontextprotocol/server-everything
 *
 * The base class drives writes as "read the whole map, mutate, write it back",
 * so `writeScopedServers` diffs the desired map against the CLI's current one
 * and issues the minimum set of add/remove calls.
 */
export class AntigravityMcpProvider extends McpProvider {
  constructor() {
    super(PROVIDER, SUPPORTED_SCOPES, SUPPORTED_TRANSPORTS);
  }

  private runAgy(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      let settled = false;
      let child: ReturnType<typeof crossSpawn> | undefined;
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          child?.kill();
          resolve({ code: null, stdout: '', stderr: 'agy command timed out' });
        }
      }, CLI_TIMEOUT_MS);

      try {
        child = crossSpawn(resolveAgyBinary(), args, { windowsHide: true });
      } catch (error) {
        clearTimeout(timeout);
        resolve({ code: null, stdout: '', stderr: (error as Error).message });
        return;
      }

      let stdout = '';
      let stderr = '';
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        resolve({ code: null, stdout, stderr: error.message });
      });
      child.on('close', (code: number | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        resolve({ code, stdout, stderr });
      });
    });
  }

  private async readCliServers(): Promise<Record<string, ProviderMcpServer>> {
    // Prefer agy's structured mcp_config.json so executable paths and arguments
    // containing spaces keep their exact boundaries without table-splitting loss.
    const fromConfig = await readStructuredConfigServers();
    if (fromConfig !== null) {
      return fromConfig;
    }

    const { code, stdout, stderr } = await this.runAgy(['mcp', 'list']);
    if (code !== 0) {
      throw new AppError(
        `Failed to list Antigravity MCP servers: ${stderr.trim() || `exit code ${code}`}`,
        {
          code: 'ANTIGRAVITY_MCP_LIST_FAILED',
          statusCode: 502,
        },
      );
    }
    const servers: Record<string, ProviderMcpServer> = {};
    if (!stdout.trim() || /No MCP servers configured/i.test(stdout)) {
      return servers;
    }

    const lines = stdout.split(/\r?\n/).filter((line) => line.trim());
    for (const line of lines) {
      const columns = line.trim().split(/\s{2,}/);
      // The header row, and any row the CLI lays out differently, is skipped
      // rather than guessed at.
      if (columns.length < 4 || /^NAME$/i.test(columns[0])) {
        continue;
      }
      const [name, type, _status, ...rest] = columns;
      const target = rest.join('  ').trim();
      const transport: McpTransport = type.toLowerCase() === 'http' ? 'http' : 'stdio';
      const tokens = transport === 'stdio' ? splitCommandTokens(target) : [];
      servers[name] = {
        provider: PROVIDER,
        name,
        scope: 'user',
        transport,
        ...(transport === 'http'
          ? { url: target }
          : { command: tokens[0], args: tokens.slice(1) }),
      };
    }
    return servers;
  }

  private async addCliServer(name: string, config: Record<string, unknown>): Promise<void> {
    const transport = String(config.transport) === 'http' ? 'http' : 'stdio';
    const target = transport === 'http'
      ? String(config.url ?? '').trim()
      : String(config.command ?? '').trim();
    if (!target) {
      throw new AppError(
        transport === 'http'
          ? `MCP server "${name}" requires a non-empty URL.`
          : `MCP server "${name}" requires a non-empty command.`,
        {
          code: 'INVALID_MCP_SERVER',
          statusCode: 400,
        },
      );
    }
    const args = ['mcp', 'add', '--type', transport];
    for (const [key, value] of Object.entries((config.env ?? {}) as Record<string, string>)) {
      args.push('--env', `${key}=${value}`);
    }
    for (const [key, value] of Object.entries((config.headers ?? {}) as Record<string, string>)) {
      args.push('--header', `${key}: ${value}`);
    }
    args.push(name, target);
    if (transport === 'stdio' && Array.isArray(config.args)) {
      args.push('--', ...(config.args as string[]));
    }

    const { code, stderr } = await this.runAgy(args);
    if (code !== 0) {
      throw new AppError(`Failed to add MCP server "${name}": ${stderr.trim()}`, {
        code: 'ANTIGRAVITY_MCP_ADD_FAILED',
        statusCode: 502,
      });
    }
  }

  private async removeCliServer(name: string): Promise<void> {
    const { code, stderr } = await this.runAgy(['mcp', 'remove', name]);
    if (code !== 0) {
      throw new AppError(`Failed to remove MCP server "${name}": ${stderr.trim()}`, {
        code: 'ANTIGRAVITY_MCP_REMOVE_FAILED',
        statusCode: 502,
      });
    }
  }

  override async upsertServer(input: UpsertProviderMcpServerInput): Promise<ProviderMcpServer> {
    const scope = input.scope ?? 'user';
    this.assertScopeAndTransport(scope, input.transport);
    const workspacePath = resolveWorkspacePath(input.workspacePath);
    const normalizedName = normalizeServerName(input.name);

    return this.withMutationLock(scope, workspacePath, async () => {
      // Only write the targeted server so unrelated servers keep their stored
      // env, headers, and enabled state intact.
      await this.addCliServer(normalizedName, this.buildServerConfig(input));
      return {
        provider: PROVIDER,
        name: normalizedName,
        scope,
        transport: input.transport,
        command: input.command,
        args: input.args,
        env: input.env,
        cwd: input.cwd,
        url: input.url,
        headers: input.headers,
        envVars: input.envVars,
        bearerTokenEnvVar: input.bearerTokenEnvVar,
        envHttpHeaders: input.envHttpHeaders,
      };
    });
  }

  override async removeServer(
    input: { name: string; scope?: McpScope; workspacePath?: string },
  ): Promise<{ removed: boolean; provider: 'antigravity'; name: string; scope: McpScope }> {
    const scope = input.scope ?? 'user';
    this.assertScope(scope);
    const workspacePath = resolveWorkspacePath(input.workspacePath);
    const normalizedName = normalizeServerName(input.name);

    return this.withMutationLock(scope, workspacePath, async () => {
      const current = await this.readCliServers();
      const removed = Object.prototype.hasOwnProperty.call(current, normalizedName);
      if (removed) {
        await this.removeCliServer(normalizedName);
      }
      return { removed, provider: PROVIDER, name: normalizedName, scope };
    });
  }

  protected async readScopedServers(
    scope: McpScope,
    _workspacePath: string,
  ): Promise<Record<string, unknown>> {
    this.assertScope(scope);
    return this.readCliServers() as unknown as Record<string, unknown>;
  }

  protected async writeScopedServers(
    scope: McpScope,
    _workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    this.assertScope(scope);
    const current = await this.readCliServers();
    const desiredNames = new Set(Object.keys(servers));

    for (const name of Object.keys(current)) {
      if (!desiredNames.has(name)) {
        await this.removeCliServer(name);
      }
    }

    for (const [name, rawConfig] of Object.entries(servers)) {
      await this.addCliServer(name, this.buildServerConfig(rawConfig as UpsertProviderMcpServerInput));
    }
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    return {
      transport: input.transport,
      command: input.command,
      args: input.args,
      env: input.env,
      url: input.url,
      headers: input.headers,
    };
  }

  protected normalizeServerConfig(
    scope: McpScope,
    name: string,
    rawConfig: unknown,
  ): ProviderMcpServer | null {
    const config = rawConfig as Record<string, unknown> | null;
    if (!config || typeof config !== 'object') {
      return null;
    }
    const transport: McpTransport = config.transport === 'http' ? 'http' : 'stdio';
    return {
      provider: PROVIDER,
      name,
      scope,
      transport,
      command: typeof config.command === 'string' ? config.command : undefined,
      args: Array.isArray(config.args) ? (config.args as string[]) : undefined,
      url: typeof config.url === 'string' ? config.url : undefined,
      env: (config.env as Record<string, string>) ?? undefined,
      headers: (config.headers as Record<string, string>) ?? undefined,
    };
  }
}
