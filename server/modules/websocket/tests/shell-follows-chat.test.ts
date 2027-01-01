import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { WebSocket } from 'ws';

import { handleShellConnection } from '@/modules/websocket/services/shell-websocket.service.js';

const START = Date.parse('2027-01-01T10:00:00Z');

/** An open Claude terminal, with the files its CLI and the Chat tab's CLI leave behind. */
function openTerminal(context: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-follows-chat-'));
  const previousConfigDirectory = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = directory;
  fs.mkdirSync(path.join(directory, 'sessions'));
  const transcript = path.join(directory, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: START });

  const frames: Array<Record<string, unknown>> = [];
  const typed: string[] = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    send: (data: string) => { frames.push(JSON.parse(data)); },
  });
  let exit: (event: { exitCode: number }) => void = () => undefined;
  const pty = {
    onData: () => undefined,
    onExit: (listener: typeof exit) => { exit = listener; },
    write: (data: string) => { typed.push(data); },
    resize: () => undefined,
    kill: () => { kills += 1; },
  };
  let kills = 0;
  let turnRunning = false;
  handleShellConnection(socket as never, {
    resolveProviderSessionId: () => 'native',
    resolveTranscriptPath: () => transcript,
    isChatTurnRunning: () => turnRunning,
    spawnPty: () => pty as never,
  });
  const open = (extra = {}) => socket.emit('message', JSON.stringify({
    type: 'init', projectPath: process.cwd(), sessionId: path.basename(directory), hasSession: true, provider: 'claude', ...extra,
  }));
  open();
  context.after(() => {
    socket.emit('close');
    exit({ exitCode: 0 });
    if (previousConfigDirectory === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = previousConfigDirectory;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  return {
    typed,
    open,
    kills: () => kills,
    type: (data: string) => socket.emit('message', JSON.stringify({ type: 'input', data })),
    setTurnRunning: (running: boolean) => { turnRunning = running; },
    setStatus: (entrypoint: string, status: string) => fs.writeFileSync(
      path.join(directory, 'sessions', `${entrypoint}.json`),
      JSON.stringify({ sessionId: 'native', entrypoint, status }),
    ),
    addTurn: (entrypoint: string) => fs.appendFileSync(
      transcript, `${JSON.stringify({ type: 'assistant', entrypoint, timestamp: new Date().toISOString() })}\n`,
    ),
    pass: (milliseconds: number) => context.mock.timers.tick(milliseconds),
    received: (type: string) => frames.filter((frame) => frame.type === type),
  };
}

test('an open terminal is told while Chat works and reloaded once Chat is done', (context) => {
  const terminal = openTerminal(context);
  terminal.setStatus('cli', 'idle');
  terminal.pass(30_000);
  assert.deepEqual(terminal.received('chat_working'), []);

  terminal.setStatus('sdk-ts', 'busy');
  terminal.setTurnRunning(true);
  terminal.addTurn('sdk-ts');
  terminal.pass(60_000);
  assert.deepEqual(terminal.received('chat_working'), [{ type: 'chat_working', working: true }]);
  assert.equal(terminal.received('conversation_moved_on').length, 0, 'not in the middle of a turn');

  terminal.setStatus('sdk-ts', 'idle');
  terminal.setTurnRunning(false);
  terminal.pass(10_000);
  assert.deepEqual(terminal.received('chat_working').at(-1), { type: 'chat_working', working: false });
  assert.equal(terminal.received('conversation_moved_on').length, 1, 'asked once');
});

test('typing is held back only while Chat works', (context) => {
  const terminal = openTerminal(context);
  terminal.type('a');
  terminal.setStatus('sdk-ts', 'busy');
  terminal.pass(2_000);
  terminal.type('b');
  terminal.type('\x1b[200~pasted\x1b[201~');
  terminal.type('\x1b[A');
  terminal.type('\x1b[?1;2c');
  terminal.type('\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\');
  terminal.setStatus('sdk-ts', 'idle');
  terminal.pass(2_000);
  terminal.type('c');
  assert.deepEqual(terminal.typed, ['a', '\x1b[?1;2c', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', 'c']);
});

test('a terminal with work of its own is neither held back nor reloaded', (context) => {
  const terminal = openTerminal(context);
  terminal.setStatus('cli', 'busy');
  terminal.setStatus('sdk-ts', 'busy');
  terminal.addTurn('sdk-ts');
  terminal.pass(60_000);
  assert.deepEqual(terminal.received('chat_working'), []);
  assert.equal(terminal.received('conversation_moved_on').length, 0);
});

test('a terminal that wrote the last turn itself stays as it is', (context) => {
  const terminal = openTerminal(context);
  terminal.pass(1_000);
  terminal.addTurn('sdk-ts');
  terminal.addTurn('cli');
  terminal.pass(60_000);
  assert.equal(terminal.received('conversation_moved_on').length, 0);
});

test('reopening a terminal during a Chat turn keeps it, and afterwards replaces it', (context) => {
  const terminal = openTerminal(context);
  terminal.pass(1_000);
  terminal.setStatus('cli', 'idle');
  terminal.setTurnRunning(true);
  terminal.addTurn('sdk-ts');
  terminal.pass(10_000);
  terminal.open();
  assert.equal(terminal.kills(), 0);

  terminal.setTurnRunning(false);
  terminal.open();
  assert.equal(terminal.kills(), 1);
});

test('what is typed after the reload was asked for does not reach the old terminal', (context) => {
  const terminal = openTerminal(context);
  terminal.setStatus('cli', 'idle');
  terminal.pass(1_000);
  terminal.addTurn('sdk-ts');
  terminal.pass(9_000);
  assert.equal(terminal.received('conversation_moved_on').length, 1);
  terminal.type('lost');
  terminal.pass(6_000);
  terminal.type('kept');
  assert.deepEqual(terminal.typed, ['kept']);
});

test('a reload waits when Chat has started the next turn, a Restart by the user does not', (context) => {
  const terminal = openTerminal(context);
  terminal.setStatus('cli', 'idle');
  terminal.pass(1_000);
  terminal.addTurn('sdk-ts');
  terminal.pass(9_000);
  terminal.setTurnRunning(true);
  terminal.open({ forceRestart: true, isReload: true });
  assert.equal(terminal.kills(), 0);

  terminal.setTurnRunning(false);
  terminal.pass(10_000);
  assert.equal(terminal.received('conversation_moved_on').length, 2, 'asked again after that turn');
  terminal.open({ forceRestart: true, isReload: true });
  assert.equal(terminal.kills(), 1);

  terminal.setTurnRunning(true);
  terminal.open({ forceRestart: true });
  assert.equal(terminal.kills(), 2);
});
