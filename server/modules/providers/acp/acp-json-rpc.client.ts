/*
 * Portions inspired by T3 Code's ACP provider (MIT).
 * Copyright (c) 2025 Ping Labs, Inc.
 */
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import type { ChildProcess } from 'node:child_process';

type JsonRpcId = string | number;

export type JsonRpcMessage = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type PendingCall = {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};

/** Minimal newline-delimited JSON-RPC 2.0 connection used by ACP stdio agents. */
export class AcpJsonRpcClient extends EventEmitter {
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, PendingCall>();
  private readonly lines: readline.Interface;

  constructor(readonly child: ChildProcess) {
    super();
    if (!child.stdout || !child.stdin) {
      throw new Error('ACP child process must expose stdin and stdout');
    }
    this.lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines.on('line', (line) => this.receiveLine(line));
    child.stdin.on('error', (error) => this.failAll(error instanceof Error ? error : new Error(String(error))));
    child.on('error', (error) => this.failAll(error));
    child.on('exit', (code, signal) => {
      this.failAll(new Error(`ACP process exited (${code ?? signal ?? 'unknown'})`));
      this.emit('exit', code, signal);
    });
  }

  call(method: string, params: unknown, timeoutMs = 300_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params });
  }

  respond(id: JsonRpcId, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: JsonRpcId, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  close(): void {
    this.lines.close();
    this.child.stdin?.end();
  }

  private write(message: JsonRpcMessage): void {
    if (!this.child.stdin?.writable) {
      throw new Error('ACP process stdin is closed');
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receiveLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.emit('protocolError', new Error('ACP process wrote invalid JSON'));
      return;
    }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) {
          const error = new Error(message.error.message || 'ACP request failed');
          Object.assign(error, { code: message.error.code, data: message.error.data });
          pending.reject(error);
        } else {
          pending.resolve(message.result);
        }
        return;
      }
    }
    if (message.method) {
      this.emit('request', message);
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}
