import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { useAuth } from '@/modules/auth';
import { createUuid, IS_PLATFORM } from '@/shared/utils';
import { expireAuthSession, isAuthTokenExpired } from '@/shared/authToken';
import type { ServerEvent } from '@/shared/types';


type ServerEventListener = (event: ServerEvent) => void;

/**
 * Where the chat socket stands. `connecting` covers a handshake the provider
 * started on purpose (after sign-in, or with a refreshed token) and the time
 * signed out; `disconnected` a socket that closed on its own (it dropped, or an
 * attempt failed) until a reconnect opens again.
 */
type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

/** Frames that carry a prompt. Losing one loses what the user wrote. */
const PROMPT_FRAME_TYPES = new Set(['chat.send', 'chat.edit-send']);
/**
 * How long the server may take to confirm a prompt before the connection is
 * taken for dead. A phone that wakes up holds a socket that still reads as
 * open and swallows everything written to it. Generous, because replacing a
 * slow but living connection only costs a reconnect.
 */
const PROMPT_RECEIPT_TIMEOUT_MS = 10_000;
/** Deliveries tried over an open socket before a prompt is given up on. */
const MAX_PROMPT_DELIVERIES = 4;

/** A prompt the server has not confirmed yet. */
type PendingPrompt = {
  frame: Record<string, unknown>;
  /** Times it was written to an open socket. */
  deliveries: number;
  receiptTimer: ReturnType<typeof setTimeout> | null;
};

type WebSocketContextType = {
  ws: WebSocket | null;
  /**
   * Sends one frame. A prompt (`chat.send`, `chat.edit-send`) is kept until
   * the server confirms it, and is sent again after a reconnect; the server
   * runs it once however often it arrives. Any other frame is dropped while
   * the socket is not open.
   */
  sendMessage: (message: unknown) => void;
  /**
   * Settles once no prompt sent to a session is waiting for its receipt: true
   * when the server has them all, false when one was given up on. Used by the
   * chat composer, so a follow-up stored over HTTP cannot start before the
   * prompt it follows.
   */
  waitForPromptReceipts: (sessionId: string) => Promise<boolean>;
  /**
   * Subscribes to every websocket frame. Returns an unsubscribe function.
   *
   * This is the primary consumption API: events are dispatched synchronously
   * to every listener, so rapid back-to-back frames cannot be coalesced or
   * dropped. Frames are deliberately not copied into React state; each
   * listener updates only the state owned by the feature that handles it.
   */
  subscribe: (listener: ServerEventListener) => () => void;
  isConnected: boolean;
  /**
   * Lets the UI tell a lost connection (`disconnected`, reconnecting every few
   * seconds) apart from the first handshake (`connecting`), so it can show the
   * former without flashing on every page load. A socket the provider replaces
   * on purpose, such as on a token refresh, reports `connecting` until the new
   * one opens, never `disconnected`.
   */
  connectionStatus: ConnectionStatus;
};

const WebSocketContext = createContext<WebSocketContextType | null>(null);

export const useWebSocket = () => {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
};

const buildWebSocketUrl = (token: string | null) => {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (IS_PLATFORM) return `${protocol}//${window.location.host}/ws`; // Platform mode: Use same domain as the page (goes through proxy)
  if (!token) return null;
  if (isAuthTokenExpired(token)) {
    expireAuthSession();
    return null;
  }
  return `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`; // OSS mode: Use same host:port that served the page
};

const useWebSocketProviderState = (): WebSocketContextType => {
  const wsRef = useRef<WebSocket | null>(null);
  const unmountedRef = useRef(false); // Track if component is unmounted
  const hasConnectedRef = useRef(false); // Track if we've ever connected (to detect reconnects)
  /**
   * Listener registry for the subscribe API. A ref (not state) because the
   * set must be readable synchronously inside `onmessage` and never trigger
   * re-renders of the provider tree.
   */
  const listenersRef = useRef(new Set<ServerEventListener>());
  // Drives `isConnected` and the workspace header's "Reconnecting" indicator.
  // Three values rather than a boolean: a first handshake still in flight must
  // not read as a lost connection, or every page load would flash the indicator.
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // Prompts not confirmed yet, by request id, in the order they were sent. A
  // ref, since only the socket callbacks read it and nothing renders from it.
  const pendingPromptsRef = useRef(new Map<string, PendingPrompt>());
  // Callers of `waitForPromptReceipts` still waiting. A ref for the same reason.
  const receiptWaitersRef = useRef<Array<{ sessionId: string; settle: (received: boolean) => void }>>([]);
  // Replaces the current socket at once. Set by `connect`, whose closure knows
  // how, and called by the receipt timer, which outlives single sockets.
  const replaceSocketRef = useRef<() => void>(() => {});
  const { isLoading: isAuthLoading, token, user } = useAuth();
  const userId = user?.id ?? null;
  // The account signed in now, for a send that began under an earlier one.
  const userIdRef = useRef(userId);
  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  const dispatch = useCallback((event: ServerEvent) => {
    for (const listener of listenersRef.current) {
      try {
        listener(event);
      } catch (error) {
        console.error('WebSocket listener error:', error);
      }
    }
  }, []);

  const settlePrompt = useCallback((requestId: string, received: boolean) => {
    const pending = pendingPromptsRef.current.get(requestId);
    if (!pending) return;
    if (pending.receiptTimer) clearTimeout(pending.receiptTimer);
    pendingPromptsRef.current.delete(requestId);

    const { sessionId } = pending.frame;
    const isLast = ![...pendingPromptsRef.current.values()].some(({ frame }) => frame.sessionId === sessionId);
    if (received && !isLast) return;
    const settled = receiptWaitersRef.current.filter((waiter) => waiter.sessionId === sessionId);
    receiptWaitersRef.current = receiptWaitersRef.current.filter((waiter) => waiter.sessionId !== sessionId);
    for (const waiter of settled) waiter.settle(received);
  }, []);

  const giveUpOnPrompt = useCallback((requestId: string) => {
    const pending = pendingPromptsRef.current.get(requestId);
    if (!pending) return;
    settlePrompt(requestId, false);
    // Shown in the chat like any other prompt the server did not take.
    dispatch({
      kind: 'protocol_error',
      code: 'SEND_NOT_CONFIRMED',
      error: 'The server did not confirm this message. Check your connection and send it again.',
      sessionId: String(pending.frame.sessionId ?? ''),
      clientRequestId: requestId,
    });
  }, [dispatch, settlePrompt]);

  const deliverPrompt = useCallback((socket: WebSocket, requestId: string) => {
    const pending = pendingPromptsRef.current.get(requestId);
    if (!pending) return;
    if (pending.receiptTimer) clearTimeout(pending.receiptTimer);

    if (pending.deliveries >= MAX_PROMPT_DELIVERIES) {
      giveUpOnPrompt(requestId);
      return;
    }

    pending.deliveries += 1;
    socket.send(JSON.stringify(pending.frame));
    pending.receiptTimer = setTimeout(() => {
      pending.receiptTimer = null;
      // Said now and not when the next socket opens, which may never happen.
      if (pending.deliveries >= MAX_PROMPT_DELIVERIES) giveUpOnPrompt(requestId);
      // Still the socket it was written to: that one is dead. If it has been
      // replaced meanwhile, the new one delivers the prompt when it opens.
      if (wsRef.current === socket) replaceSocketRef.current();
    }, PROMPT_RECEIPT_TIMEOUT_MS);
  }, [giveUpOnPrompt]);

  // Named function expression so the reconnect timer below can call itself
  // without reading the `connect` binding while it is still initializing.
  const connect = useCallback(function connect() {
    if (unmountedRef.current) return; // Prevent connection if unmounted
    if (!IS_PLATFORM && (isAuthLoading || !user)) return;
    try {
      // Construct WebSocket URL
      const wsUrl = buildWebSocketUrl(token);

      if (!wsUrl) return console.warn('No authentication token found for WebSocket connection');

      const websocket = new WebSocket(wsUrl);
      // Store connecting sockets too, so a token refresh can close them before
      // their handshake completes with stale credentials.
      wsRef.current = websocket;

      replaceSocketRef.current = () => {
        if (wsRef.current !== websocket) return;
        // Not left to `onclose`: closing waits for an answer from the other
        // end, which on a dead connection can take minutes.
        websocket.onopen = null;
        websocket.onmessage = null;
        websocket.onclose = null;
        websocket.onerror = null;
        websocket.close();
        wsRef.current = null;
        setConnectionStatus('disconnected');
        connect();
      };

      websocket.onopen = () => {
        setConnectionStatus('connected');
        // Before anything asks the server about its sessions, so the answer
        // already counts these turns as running.
        for (const requestId of [...pendingPromptsRef.current.keys()]) {
          deliverPrompt(websocket, requestId);
        }
        if (hasConnectedRef.current) {
          // This is a reconnect — signal so components can catch up on missed messages
          dispatch({ kind: 'websocket_reconnected', timestamp: Date.now() });
        }
        hasConnectedRef.current = true;
      };

      websocket.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as ServerEvent;
          if (data.kind === 'chat_send_received') {
            settlePrompt(String(data.clientRequestId ?? ''), true);
            return;
          }
          dispatch(data);
        } catch (error) {
          console.error('Error parsing WebSocket message:', error);
        }
      };

      websocket.onclose = () => {
        if (wsRef.current !== websocket) {
          return;
        }
        // Also reached when the very first attempt fails, which is a lost
        // connection too. The effect cleanup detaches this handler before
        // closing a socket on purpose, so a token refresh never gets here.
        setConnectionStatus('disconnected');
        wsRef.current = null;

        // Attempt to reconnect after 3 seconds
        reconnectTimeoutRef.current = setTimeout(() => {
          if (unmountedRef.current) return; // Prevent reconnection if unmounted
          connect();
        }, 3000);
      };

      websocket.onerror = (error) => {
        console.error('WebSocket error:', error);
      };

    } catch (error) {
      console.error('Error creating WebSocket connection:', error);
    }
  }, [deliverPrompt, dispatch, isAuthLoading, settlePrompt, token, user]); // reconnect with current authentication state

  // Declared after `connect` so the effect body does not reference it before
  // initialization. `connect` is memoized on [isAuthLoading, token, user] and
  // on callbacks that never change, so depending on it reconnects on exactly
  // the same transitions as the previous [isAuthLoading, token, user] list.
  useEffect(() => {
    // The cleanup below sets unmountedRef = true. Without this reset, every
    // re-run of the effect (e.g. on token refresh) would short-circuit connect()
    // at its unmounted guard and leave the socket permanently disconnected.
    unmountedRef.current = false;
    if (!IS_PLATFORM && (isAuthLoading || !user)) {
      if (!isAuthLoading) {
        // Signed out: what was still on its way must not go out under the
        // next account.
        for (const requestId of [...pendingPromptsRef.current.keys()]) settlePrompt(requestId, false);
      }
      return undefined;
    }
    connect();

    return () => {
      unmountedRef.current = true;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      const activeSocket = wsRef.current;
      if (activeSocket) {
        // Prevent the intentionally closed, old-token socket from scheduling
        // a reconnect after the refreshed-token effect has already started.
        activeSocket.onopen = null;
        activeSocket.onmessage = null;
        activeSocket.onclose = null;
        activeSocket.onerror = null;
        activeSocket.close();
        wsRef.current = null;
      }
      // What comes next is a socket with a refreshed token, or none after a
      // sign-out or session expiry. Either way it starts from a fresh
      // handshake: the socket closed here is no longer live, and a drop seen
      // before must not show as "Reconnecting" after the next sign-in.
      setConnectionStatus('connecting');
    };
  }, [connect, isAuthLoading, settlePrompt, user]); // reconnect after authentication or token refresh

  const sendMessage = useCallback((message: unknown) => {
    const socket = wsRef.current;
    const isOpen = socket?.readyState === WebSocket.OPEN;
    const frame = message as Record<string, unknown> | null;
    if (typeof frame?.type === 'string' && PROMPT_FRAME_TYPES.has(frame.type)) {
      // A send can outlast its account: it began before a sign-out and its
      // upload ended after it. `userId` is the account it began under.
      if (!IS_PLATFORM && userId !== userIdRef.current) {
        console.warn('Not sending a prompt written under another account');
        return;
      }
      // A caller names the prompt itself to send one again under its old id:
      // the server then runs it once, if it had arrived after all.
      const requestId = typeof frame.clientRequestId === 'string' ? frame.clientRequestId : createUuid();
      pendingPromptsRef.current.set(requestId, {
        frame: { ...frame, clientRequestId: requestId },
        deliveries: 0,
        receiptTimer: null,
      });
      // Not open: it goes out as soon as a socket is.
      if (socket && isOpen) deliverPrompt(socket, requestId);
      return;
    }
    if (socket && isOpen) {
      socket.send(JSON.stringify(message));
    } else {
      console.warn('WebSocket not connected');
    }
  }, [deliverPrompt, userId]);

  const waitForPromptReceipts = useCallback((sessionId: string) => {
    if (![...pendingPromptsRef.current.values()].some(({ frame }) => frame.sessionId === sessionId)) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((settle) => {
      receiptWaitersRef.current.push({ sessionId, settle });
    });
  }, []);

  const subscribe = useCallback((listener: ServerEventListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const value: WebSocketContextType = useMemo(() =>
  ({
    ws: wsRef.current,
    sendMessage,
    waitForPromptReceipts,
    subscribe,
    isConnected: connectionStatus === 'connected',
    connectionStatus,
  }), [sendMessage, waitForPromptReceipts, subscribe, connectionStatus]);

  return value;
};

/** Mounted once by App; owns the single chat websocket that the chat, project-workspace and task-master modules subscribe to. */
export const WebSocketProvider = ({ children }: { children: React.ReactNode }) => {
  const webSocketData = useWebSocketProviderState();

  return (
    <WebSocketContext.Provider value={webSocketData}>
      {children}
    </WebSocketContext.Provider>
  );
};

export default WebSocketContext;
