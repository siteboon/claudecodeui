/**
 * Claude Desktop live-session bridge.
 *
 * Claude Desktop 3P runs a bundled `claude.exe` per open conversation. That
 * process exposes a private cross-session message pipe and writes the same
 * JSONL transcript Claude Code uses. This adapter lets the web UI inject a
 * user turn into the *running* Desktop process and stream its reply back from
 * the transcript, instead of spawning a second CLI process that would fight
 * the Desktop window over the same session.
 *
 * Consumed by `claude-runtime.provider.ts` before it starts an SDK query.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { sessionsDb } from '@/modules/database/index.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

const execFileAsync = promisify(execFile);
const PROVIDER = 'claude' as const;
const SESSION_POLL_INTERVAL_MS = 300;
const SESSION_COMPLETE_GRACE_MS = 1_500;
const SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const PIPE_CLOSE_DELAY_MS = 750;

type ClaudeDesktopLiveSession = {
  pid: number;
  sessionId: string;
  socketPath: string;
  cwd?: string;
};

type ClaudeDesktopLiveTurnInput = {
  sessionId: string;
  providerSessionId: string;
  command: string;
  ws: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
};

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

function claudeSessionsDirectory(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isRecord(value: unknown): value is AnyRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Finds the live Claude Desktop process for a provider session id.
 * The registry is written by the bundled Claude Code CLI under
 * `~/.claude/sessions/<pid>.json`.
 */
export async function findActiveClaudeDesktopSession(
  providerSessionId: string,
): Promise<ClaudeDesktopLiveSession | undefined> {
  const directory = claudeSessionsDirectory();
  let names: string[];
  try {
    names = await fsp.readdir(directory);
  } catch {
    return undefined;
  }

  const candidates: Array<ClaudeDesktopLiveSession & { updatedAt: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.json')) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(await fsp.readFile(path.join(directory, name), 'utf8'));
    } catch {
      continue;
    }
    if (!isRecord(entry)) {
      continue;
    }
    if (entry.sessionId !== providerSessionId) {
      continue;
    }
    if (typeof entry.pid !== 'number' || typeof entry.messagingSocketPath !== 'string') {
      continue;
    }
    if (!isProcessAlive(entry.pid)) {
      continue;
    }
    candidates.push({
      pid: entry.pid,
      sessionId: entry.sessionId,
      socketPath: entry.messagingSocketPath,
      ...(typeof entry.cwd === 'string' ? { cwd: entry.cwd } : {}),
      updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
    });
  }

  candidates.sort((left, right) => right.updatedAt - left.updatedAt);
  const found = candidates[0];
  if (!found) {
    return undefined;
  }
  const { updatedAt: _updatedAt, ...session } = found;
  return session;
}

const WINDOWS_ENV_READER = String.raw`
$code = @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class BridgeProcEnv {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int retLen);
  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr ExitStatus; public IntPtr PebBaseAddress; public IntPtr AffinityMask; public IntPtr BasePriority; public IntPtr UniqueProcessId; public IntPtr InheritedFromUniqueProcessId; }
  public static string GetEnv(int pid, string name) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      PBI pbi = new PBI(); int ret;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret) != 0) return "";
      byte[] b = new byte[8]; IntPtr r;
      if (!ReadProcessMemory(h, (IntPtr)(pbi.PebBaseAddress.ToInt64() + 0x20), b, 8, out r)) return "";
      IntPtr pp = (IntPtr)BitConverter.ToInt64(b, 0);
      if (!ReadProcessMemory(h, (IntPtr)(pp.ToInt64() + 0x80), b, 8, out r)) return "";
      IntPtr envp = (IntPtr)BitConverter.ToInt64(b, 0);
      StringBuilder sb = new StringBuilder();
      for (int i = 0; i < 256; i++) {
        byte[] chunk = new byte[256]; IntPtr rd;
        if (!ReadProcessMemory(h, (IntPtr)(envp.ToInt64() + i * 256), chunk, 256, out rd) || rd.ToInt64() < 256) break;
        string s = Encoding.Unicode.GetString(chunk);
        sb.Append(s);
        if (sb.Length >= 2 && sb[sb.Length - 1] == '\0' && sb[sb.Length - 2] == '\0') break;
      }
      foreach (string entry in sb.ToString().Split('\0')) {
        if (entry.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase)) return entry.Substring(name.Length + 1);
      }
      return "";
    } finally { CloseHandle(h); }
  }
}
"@
Add-Type -TypeDefinition $code -Language CSharp
[BridgeProcEnv]::GetEnv(PID_PLACEHOLDER, 'NAME_PLACEHOLDER')
`;

async function readProcessEnvironmentVariable(pid: number, name: string): Promise<string | undefined> {
  if (process.platform === 'win32') {
    const script = WINDOWS_ENV_READER
      .replace('PID_PLACEHOLDER', String(pid))
      .replace('NAME_PLACEHOLDER', name);
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { timeout: 8_000, windowsHide: true, maxBuffer: 64 * 1024 },
      );
      const value = stdout.trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  }

  try {
    const raw = await fsp.readFile(`/proc/${pid}/environ`, 'utf8');
    for (const entry of raw.split('\0')) {
      if (entry.startsWith(`${name}=`)) {
        return entry.slice(name.length + 1) || undefined;
      }
    }
  } catch {
    // macOS and other Unix hosts are not covered by this Windows-first bridge.
  }
  return undefined;
}

async function messagingToken(session: ClaudeDesktopLiveSession): Promise<string | undefined> {
  const cacheKey = `${session.pid}:${session.socketPath}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token;
  }
  const token = await readProcessEnvironmentVariable(session.pid, 'CLAUDE_CODE_MESSAGING_TOKEN');
  if (token) {
    tokenCache.set(cacheKey, { token, expiresAt: Date.now() + 5 * 60 * 1000 });
  }
  return token;
}

/**
 * Sends one user turn to the running Desktop process over its private pipe.
 * Protocol: newline-delimited JSON, auth line first, then a user frame.
 */
async function injectClaudeDesktopMessage(session: ClaudeDesktopLiveSession, token: string, content: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = net.connect(session.socketPath);
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    socket.setTimeout(5_000, () => finish(new Error('Claude Desktop 消息管道连接超时')));
    socket.once('error', (error) => finish(error));
    socket.once('connect', () => {
      const auth = JSON.stringify({ type: 'auth', token });
      const user = JSON.stringify({ type: 'user', message: { role: 'user', content } });
      socket.write(`${auth}\n${user}\n`);
      setTimeout(() => finish(), PIPE_CLOSE_DELAY_MS);
    });
  });
}

function transcriptPathFor(sessionId: string, providerSessionId: string, cwd?: string): string | undefined {
  try {
    const indexed = sessionsDb.getSessionById(sessionId)?.jsonl_path;
    if (indexed && fs.existsSync(indexed)) {
      return indexed;
    }
  } catch {
    // Standalone tooling and early boot may not have the sessions table yet.
  }

  const projectsRoot = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  try {
    if (cwd) {
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
      const direct = path.join(projectsRoot, encoded, `${providerSessionId}.jsonl`);
      if (fs.existsSync(direct)) {
        return direct;
      }
    }
    for (const directory of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!directory.isDirectory()) {
        continue;
      }
      const candidate = path.join(projectsRoot, directory.name, `${providerSessionId}.jsonl`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Fall through to the caller's error message.
  }
  return undefined;
}

function isUserTextRow(entry: AnyRecord): boolean {
  if (entry.type !== 'user') {
    return false;
  }
  const message = entry.message;
  if (!isRecord(message) || message.role !== 'user') {
    return false;
  }
  if (typeof message.content === 'string') {
    return true;
  }
  if (!Array.isArray(message.content)) {
    return false;
  }
  return !message.content.some((part) => isRecord(part) && part.type === 'tool_result');
}

function isTurnCompleteRow(entry: AnyRecord): boolean {
  if (entry.type === 'system' && entry.subtype === 'stop_hook_summary') {
    return true;
  }
  return entry.type === 'assistant'
    && isRecord(entry.message)
    && typeof entry.message.stop_reason === 'string'
    && entry.message.stop_reason !== 'tool_use';
}

async function readAppendedLines(
  filePath: string,
  offset: number,
  buffer: string,
): Promise<{ offset: number; buffer: string; lines: string[] }> {
  const stat = await fsp.stat(filePath);
  if (stat.size <= offset) {
    return { offset, buffer, lines: [] };
  }
  const length = stat.size - offset;
  const chunk = Buffer.alloc(length);
  const handle = await fsp.open(filePath, 'r');
  try {
    await handle.read(chunk, 0, length, offset);
  } finally {
    await handle.close();
  }
  const combined = buffer + chunk.toString('utf8');
  const lines = combined.split('\n');
  const rest = lines.pop() ?? '';
  return { offset: stat.size, buffer: rest, lines };
}

/**
 * Streams one Desktop turn from the shared JSONL transcript to the web UI.
 * The injected user row itself is skipped because the client already rendered
 * the prompt optimistically; tool results and assistant rows are forwarded.
 */
async function streamDesktopTranscript(
  filePath: string,
  startOffset: number,
  input: ClaudeDesktopLiveTurnInput,
  ws: ProviderRuntimeWriter,
): Promise<void> {
  let offset = startOffset;
  let buffer = '';
  let lastDataAt = Date.now();
  let sawAssistantEnd = false;
  let completed = false;

  while (!completed) {
    await new Promise((resolve) => setTimeout(resolve, SESSION_POLL_INTERVAL_MS));
    let read: { offset: number; buffer: string; lines: string[] };
    try {
      read = await readAppendedLines(filePath, offset, buffer);
    } catch {
      break;
    }
    offset = read.offset;
    buffer = read.buffer;
    if (read.lines.length > 0) {
      lastDataAt = Date.now();
    }

    for (const line of read.lines) {
      if (!line.trim()) {
        continue;
      }
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(entry)) {
        continue;
      }
      if (isTurnCompleteRow(entry)) {
        sawAssistantEnd = true;
      }
      if (isUserTextRow(entry)) {
        continue;
      }
      const normalized = input.context.normalizeMessage(entry, input.sessionId);
      for (const message of normalized) {
        ws.send(message);
      }
    }

    if (sawAssistantEnd && Date.now() - lastDataAt >= SESSION_COMPLETE_GRACE_MS) {
      completed = true;
    } else if (Date.now() - lastDataAt >= SESSION_IDLE_TIMEOUT_MS) {
      break;
    }
  }
}

/**
 * Handles a turn against a live Claude Desktop session. Returns false when no
 * live Desktop process owns this provider session, so the caller can use the
 * normal SDK path. Returns true once the live path took ownership of the turn.
 */
export async function runClaudeDesktopLiveTurn(input: ClaudeDesktopLiveTurnInput): Promise<boolean> {
  const session = await findActiveClaudeDesktopSession(input.providerSessionId);
  if (!session) {
    return false;
  }

  const fail = (content: string) => {
    input.ws.send(createNormalizedMessage({
      kind: 'error',
      content,
      sessionId: input.sessionId,
      provider: PROVIDER,
    }));
    input.ws.send(createCompleteMessage({
      provider: PROVIDER,
      sessionId: input.sessionId,
      actualSessionId: input.providerSessionId,
      exitCode: 1,
    }));
  };

  const transcriptPath = transcriptPathFor(input.sessionId, input.providerSessionId, session.cwd);
  if (!transcriptPath) {
    fail('找不到 Claude Desktop 当前会话的 transcript，无法同步回复。');
    return true;
  }

  const token = await messagingToken(session);
  if (!token) {
    fail('无法读取 Claude Desktop 的消息管道认证信息。请确认 Claude Desktop 正在运行。');
    return true;
  }

  let startOffset = 0;
  try {
    startOffset = (await fsp.stat(transcriptPath)).size;
    await injectClaudeDesktopMessage(session, token, input.command);
  } catch (error) {
    fail(`发送到 Claude Desktop 失败：${error instanceof Error ? error.message : String(error)}`);
    return true;
  }

  await streamDesktopTranscript(transcriptPath, startOffset, input, input.ws);
  input.ws.send(createCompleteMessage({
    provider: PROVIDER,
    sessionId: input.sessionId,
    actualSessionId: input.providerSessionId,
    exitCode: 0,
  }));
  return true;
}
