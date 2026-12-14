import { execFile, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import spawn from 'cross-spawn';

import { AcpJsonRpcClient } from './acp-json-rpc.client.js';
import { extractAcpModels, type AcpProviderPreset } from './acp-runtime.js';
import type { AcpSessionResult } from './acp.types.js';

/**
 * Whether an ACP agent is signed in. Agents may keep their token in the OS
 * keyring, so no file on disk reliably says so. The one reliable check is the
 * agent itself: `session/new` succeeds only for a signed-in agent, and creating
 * a session runs no model turn, so the check costs no quota. The same session
 * refreshes the provider's model list.
 */
export type AcpAccount = {
  authenticated: boolean;
  /** Whatever the agent reports as account identity (plan name, email, …). */
  identity: string | null;
  error: string | null;
};

export type AcpAccountProbeConfig = {
  preset: AcpProviderPreset;
  /** Shown when the agent rejects the session as signed out. */
  signInHint: string;
  /** Reads the account identity from the `session/new` result. */
  readIdentity?(session: AcpSessionResult): string | null;
  /**
   * Agents that save every session (even one with no turn) leave the probe's
   * session behind; this deletes it once the agent has exited. Best effort.
   */
  deleteSession?(binary: string, sessionId: string): Promise<void>;
};

export type AcpAccountProbeDependencies = {
  spawnProcess?: (command: string, args: string[], options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ['pipe', 'pipe', 'pipe'];
  }) => ChildProcess;
  now?: () => number;
  timeoutMs?: number;
  /** Overrides `config.deleteSession` (tests). */
  deleteSession?: (sessionId: string) => Promise<void>;
};

/** Runs `<binary> ...args` and resolves when it exits successfully. */
export const execCli = (binary: string, args: string[], timeoutMs = 15_000): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, env: process.env }, (error) => (error ? reject(error) : resolve()));
  });

/** Resolves once the child has exited, or after `ms` if it never says so. */
const waitForExit = (child: ChildProcess, ms: number): Promise<void> => new Promise((resolve) => {
  if (child.exitCode !== null && child.exitCode !== undefined) {
    resolve();
    return;
  }
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  child.once('exit', () => {
    clearTimeout(timer);
    resolve();
  });
});

/** A signed-in result stays good for a while; a signed-out one is retried soon so a fresh login shows up quickly. */
const SIGNED_IN_TTL_MS = 5 * 60_000;
const SIGNED_OUT_TTL_MS = 15_000;
const NOT_SIGNED_IN = /not (logged|signed) in|authenticat|auth_required|login/i;

async function runProbe(config: AcpAccountProbeConfig, dependencies: AcpAccountProbeDependencies): Promise<AcpAccount> {
  const { preset } = config;
  const timeoutMs = dependencies.timeoutMs ?? 30_000;
  const binary = preset.command();
  const cwd = await mkdtemp(path.join(os.tmpdir(), `cloudcli-${preset.provider}-probe-`));
  const child = (dependencies.spawnProcess ?? spawn)(binary, preset.args, {
    cwd,
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', () => undefined);
  const client = new AcpJsonRpcClient(child);
  // The agent may ask the client things while it starts; a probe answers none of them.
  client.on('request', (message: { id?: string | number; method?: string }) => {
    if (message.id !== undefined) client.respondError(message.id, -32601, `Not supported: ${message.method ?? ''}`);
  });
  let probeSessionId: string | null = null;
  try {
    const init = await client.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'cloudcli-account-probe', version: '1' },
    }, timeoutMs) as { agentCapabilities?: { sessionCapabilities?: { close?: unknown } } };
    const session = await client.call('session/new', { cwd, mcpServers: [] }, timeoutMs) as AcpSessionResult;
    probeSessionId = typeof session.sessionId === 'string' && session.sessionId ? session.sessionId : null;
    extractAcpModels(session, preset);
    if (session.sessionId && init.agentCapabilities?.sessionCapabilities?.close) {
      await client.call('session/close', { sessionId: session.sessionId }, 5_000).catch(() => undefined);
    }
    return { authenticated: Boolean(session.sessionId), identity: config.readIdentity?.(session) ?? null, error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { authenticated: false, identity: null, error: NOT_SIGNED_IN.test(message) ? config.signInHint : message };
  } finally {
    client.close();
    const exited = waitForExit(child, 3_000);
    child.kill();
    await exited;
    const deleteSession = dependencies.deleteSession
      ?? (config.deleteSession ? (id: string) => config.deleteSession!(binary, id) : null);
    if (probeSessionId && deleteSession) {
      // Best effort: a session left behind is clutter, not a failed probe.
      await deleteSession(probeSessionId).catch(() => undefined);
    }
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type AcpAccountProbe = {
  /** Shown when the agent is signed out; also the auth status fallback. */
  readonly signInHint: string;
  /** Probes sign-in through ACP, cached, with concurrent callers sharing one probe. */
  get(options?: { force?: boolean }, dependencies?: AcpAccountProbeDependencies): Promise<AcpAccount>;
  /** Test hook. */
  reset(): void;
};

export function createAcpAccountProbe(config: AcpAccountProbeConfig): AcpAccountProbe {
  let cached: { value: AcpAccount; at: number } | null = null;
  let inflight: Promise<AcpAccount> | null = null;
  return {
    signInHint: config.signInHint,
    async get(options = {}, dependencies = {}) {
      const now = (dependencies.now ?? Date.now)();
      if (!options.force && cached) {
        const ttl = cached.value.authenticated ? SIGNED_IN_TTL_MS : SIGNED_OUT_TTL_MS;
        if (now - cached.at < ttl) return cached.value;
      }
      inflight ??= runProbe(config, dependencies)
        .then((value) => {
          cached = { value, at: (dependencies.now ?? Date.now)() };
          return value;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    reset() {
      cached = null;
      inflight = null;
    },
  };
}
