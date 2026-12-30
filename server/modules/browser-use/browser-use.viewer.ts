import { WebSocket } from 'ws';

import type { BrowserUseViewer } from '@/shared/types.js';

const VIEWER_SOCKET_PATH_PATTERN = /^\/api\/browser-use\/sessions\/([^/]+)\/viewer\/websockify$/;

/** Used by browser-use.routes.ts to set the viewer cookie, and by the server to read it. */
export const VIEWER_COOKIE_NAME = 'browser_use_viewer_token';
/** How long the link behind Take control can wait to be opened. */
export const VIEWER_TICKET_TTL_MS = 60_000;
const DEFAULT_VIEWER_TOKEN_TTL_MS = 30 * 60 * 1000;
const parsedViewerTokenTtlMs = Number.parseInt(
  process.env.CLOUDCLI_BROWSER_USE_VIEWER_TOKEN_TTL_MS || String(DEFAULT_VIEWER_TOKEN_TTL_MS),
  10,
);
/** How long the viewer cookie opens a new live view. A view that is open stays open. */
export const VIEWER_TOKEN_TTL_MS =
  Number.isFinite(parsedViewerTokenTtlMs) && parsedViewerTokenTtlMs > 0
    ? parsedViewerTokenTtlMs
    : DEFAULT_VIEWER_TOKEN_TTL_MS;

/** The path every viewer request of a session starts with, and the scope of its cookie. */
export function getViewerBasePath(sessionId: string): string {
  return `/api/browser-use/sessions/${encodeURIComponent(sessionId)}/viewer`;
}

/**
 * The session of a live view's WebSocket path, or null for every other path. Used by
 * browser-use.auth.ts to check the upgrade, and by the websocket module to route it.
 */
export function readViewerSocketSessionId(pathname: string): string | null {
  const encodedId = VIEWER_SOCKET_PATH_PATTERN.exec(pathname)?.[1];
  try {
    return encodedId ? decodeURIComponent(encodedId) : null;
  } catch {
    return null;
  }
}

/** The one-time link that swaps a ticket for the viewer cookie. */
export function getViewerOpenUrl(sessionId: string, ticket: string): string {
  return `${getViewerBasePath(sessionId)}/open?ticket=${encodeURIComponent(ticket)}`;
}

/** The noVNC page itself. It carries no credential, so it is safe in history and logs. */
export function getViewerPageUrl(sessionId: string): string {
  const basePath = getViewerBasePath(sessionId);
  const params = new URLSearchParams({
    autoconnect: '1',
    resize: 'scale',
    reconnect: '1',
    path: `${basePath}/websockify`,
  });
  return `${basePath}/vnc.html?${params.toString()}`;
}

/** Codes such as 1005 and 1006 only describe a closed socket; sending one makes `close` throw. */
function isSendableCloseCode(code: number): boolean {
  return (code >= 3000 && code <= 4999)
    || (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code));
}

/**
 * Connects a live view to the websockify of its session, and counts the views that are open.
 * Used by browser-use.service.ts, which checks the session and hears when nobody looks any more.
 */
export function handleViewerWebSocket(
  clientWs: WebSocket,
  pathname: string,
  getSessionViewer: (sessionId: string) => BrowserUseViewer | null | undefined,
  onLastViewClosed?: (sessionId: string) => void,
) {
  const sessionId = readViewerSocketSessionId(pathname);
  const viewer = sessionId ? getSessionViewer(sessionId) : null;
  if (!sessionId || !viewer) {
    clientWs.close(4404, 'Browser viewer not found');
    return;
  }

  viewer.openViews += 1;
  const upstream = new WebSocket(`ws://127.0.0.1:${viewer.websockifyPort}`, {
    origin: viewer.websockifyOrigin,
  });
  upstream.on('open', () => {
    clientWs.on('message', (data) => {
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(data);
      }
    });
    upstream.on('message', (data) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(data);
      }
    });
  });
  upstream.on('close', (code, reason) => {
    if (clientWs.readyState !== WebSocket.OPEN) {
      return;
    }
    if (isSendableCloseCode(code)) {
      clientWs.close(code, reason);
    } else {
      clientWs.close(1011, 'Browser viewer closed');
    }
  });
  upstream.on('error', () => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(4502, 'Browser viewer upstream error');
    }
  });
  clientWs.on('close', () => {
    viewer.openViews -= 1;
    viewer.lastViewClosedAt = Date.now();
    upstream.close();
    if (viewer.openViews === 0) {
      onLastViewClosed?.(sessionId);
    }
  });
}
