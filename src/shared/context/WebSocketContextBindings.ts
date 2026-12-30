import { createContext, useContext } from 'react';

import type { ServerEvent } from '@/shared/types';

export type ServerEventListener = (event: ServerEvent) => void;

/**
 * Where the chat socket stands. `connecting` covers a handshake the provider
 * started on purpose (after sign-in, or with a refreshed token) and the time
 * signed out; `disconnected` a socket that closed on its own (it dropped, or an
 * attempt failed) until a reconnect opens again.
 */
export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

export type WebSocketContextType = {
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

export const WebSocketContext = createContext<WebSocketContextType | null>(null);

export const useWebSocket = () => {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocket must be used within a WebSocketProvider');
  }
  return context;
};
