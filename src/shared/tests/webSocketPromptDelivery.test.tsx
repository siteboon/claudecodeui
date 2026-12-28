import assert from 'node:assert/strict';

import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { ServerEvent } from '@/shared/types';

/**
 * Issues #1270 and #1452: a prompt sent while the chat socket was down, or
 * over a connection that was dead but still read as open, was gone without a
 * word. These watch what a server on the other end would receive.
 */

const AUTH = vi.hoisted(() => {
  const user = { id: 1 };
  return { user, current: { user, token: 'token-1', isLoading: false } as { user: { id: number } | null; token: string | null; isLoading: boolean } };
});
vi.mock('@/modules/auth', () => ({ useAuth: () => AUTH.current }));

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) { this.sent.push(JSON.parse(data)); }

  // A dead connection answers no closing handshake, so `close` does not fire.
  close() { this.readyState = FakeWebSocket.CLOSED; }

  opens() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }

  drops() { this.readyState = FakeWebSocket.CLOSED; this.onclose?.(); }

  confirms(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ kind: 'chat_send_received', clientRequestId: frame.clientRequestId, sessionId: frame.sessionId }) });
  }
}

const { WebSocketProvider, useWebSocket } = await import('@/shared/context/WebSocketContext');

let send: (message: unknown) => void = () => {};
let events: ServerEvent[] = [];

function Client() {
  const { sendMessage, subscribe } = useWebSocket();
  useEffect(() => {
    send = sendMessage;
    return subscribe((event) => { events.push(event); });
  }, [sendMessage, subscribe]);
  return null;
}

const tree = () => <WebSocketProvider><Client /></WebSocketProvider>;
const latest = () => FakeWebSocket.instances.at(-1)!;
const run = (step: () => void) => act(step);
const wait = (milliseconds: number) => act(() => { vi.advanceTimersByTime(milliseconds); });
const prompt = (content: string) => ({ type: 'chat.send', sessionId: 'session-1', content });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  FakeWebSocket.instances = [];
  AUTH.current = { user: AUTH.user, token: 'token-1', isLoading: false };
  events = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a confirmed prompt is sent once', () => {
  render(tree());
  run(() => latest().opens());
  run(() => send(prompt('hello')));
  run(() => latest().confirms(latest().sent[0]));
  wait(60_000);

  assert.equal(FakeWebSocket.instances.length, 1);
  assert.deepEqual(latest().sent.map((frame) => frame.content), ['hello']);
});

test('prompts written while disconnected go out in order once connected again', () => {
  render(tree());
  run(() => latest().opens());
  run(() => latest().drops());
  run(() => { send(prompt('first')); send(prompt('second')); });
  wait(3_000);
  run(() => latest().opens());

  assert.equal(FakeWebSocket.instances.length, 2);
  assert.deepEqual(latest().sent.map((frame) => frame.content), ['first', 'second']);
});

test('a prompt swallowed by a dead connection is sent again over a new one, under the same id', () => {
  render(tree());
  run(() => latest().opens());
  const dead = latest();
  run(() => send(prompt('hello')));
  wait(10_000);

  // Replaced without waiting for the dead socket to report that it closed.
  assert.notEqual(latest(), dead);
  run(() => latest().opens());
  assert.deepEqual(latest().sent, dead.sent);
  assert.ok(latest().sent[0].clientRequestId);

  run(() => latest().confirms(latest().sent[0]));
  wait(60_000);
  assert.equal(FakeWebSocket.instances.length, 2);
});

test('a prompt nobody ever confirms is reported in its chat instead of tried forever', () => {
  render(tree());
  run(() => latest().opens());
  run(() => send(prompt('hello')));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    wait(10_000);
    if (latest().readyState === FakeWebSocket.CONNECTING) run(() => latest().opens());
  }

  assert.equal(FakeWebSocket.instances.flatMap((socket) => socket.sent).length, 4);
  const failure = events.find((event) => event.kind === 'protocol_error');
  assert.equal(failure?.code, 'SEND_NOT_CONFIRMED');
  assert.equal(failure?.sessionId, 'session-1');
});

test('an unsent prompt does not go out under the next account', () => {
  const view = render(tree());
  run(() => latest().opens());
  run(() => latest().drops());
  run(() => send(prompt('private')));
  AUTH.current = { user: null, token: null, isLoading: false };
  view.rerender(tree());
  AUTH.current = { user: { id: 2 }, token: 'token-2', isLoading: false };
  view.rerender(tree());
  run(() => latest().opens());

  assert.deepEqual(latest().sent, []);
});

test('other frames are still dropped while disconnected', () => {
  render(tree());
  run(() => latest().opens());
  run(() => latest().drops());
  run(() => send({ type: 'chat.abort', sessionId: 'session-1' }));
  wait(3_000);
  run(() => latest().opens());

  assert.deepEqual(latest().sent, []);
});
