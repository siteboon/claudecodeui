import type { RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';

import { readViewerSocketSessionId } from './browser-use.viewer.js';

type HasViewerAccess = (sessionId: string, grant: string) => boolean;

const VIEWER_PATH_PATTERN = /^\/sessions\/([^/]+)\/viewer(?:\/|$)/;
const VIEWER_OPEN_PATH_PATTERN = /^\/sessions\/[^/]+\/viewer\/open\/?$/;

const VIEWER_OPEN_WINDOW_MS = 60_000;
const VIEWER_OPEN_FAILURE_LIMIT = 30;

function decodeOrNull(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function readCookieValue(header: string | undefined, name: string): string | null {
  const prefix = `${name}=`;
  const cookie = header
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return cookie ? decodeOrNull(cookie.slice(prefix.length)) : null;
}

/**
 * Creates the Browser API authentication middleware consumed by the server
 * composition root. Viewer pages accept only the viewer cookie of their own
 * session; every other Browser API route delegates to the normal application auth.
 */
export function createBrowserUseApiAuthentication(
  authenticateToken: RequestHandler,
  hasViewerAccess: HasViewerAccess,
  viewerCookieName: string,
): RequestHandler {
  return (req, res, next) => {
    const path = req.path || '';
    const match = VIEWER_PATH_PATTERN.exec(path);
    if (!match) {
      return authenticateToken(req, res, next);
    }

    // The route itself checks the one-time ticket, because checking it also uses it up.
    if (VIEWER_OPEN_PATH_PATTERN.test(path)) {
      next();
      return;
    }

    const sessionId = decodeOrNull(match[1]);
    const grant = readCookieValue(req.headers.cookie, viewerCookieName);
    if (sessionId && grant && hasViewerAccess(sessionId, grant)) {
      next();
      return;
    }

    res.status(401).json({
      error: 'Browser viewer access has ended. Press Take control in the Co-browse tab to open it again.',
    });
  };
}

/**
 * Creates the Browser viewer upgrade validator consumed by the WebSocket
 * composition root. Only the exact noVNC websockify path is eligible.
 */
export function createBrowserUseViewerWebSocketAuthentication(
  hasViewerAccess: HasViewerAccess,
  viewerCookieName: string,
): (pathname: string, cookieHeader: string | undefined) => boolean {
  return (pathname, cookieHeader) => {
    const sessionId = readViewerSocketSessionId(pathname);
    const grant = readCookieValue(cookieHeader, viewerCookieName);
    return Boolean(sessionId && grant && hasViewerAccess(sessionId, grant));
  };
}

/**
 * Limits how often a wrong ticket can be presented for one session, used by the
 * server composition root in front of the Browser API. Only the ticket exchange
 * is counted: the viewer loads dozens of files at once, and those carry the cookie.
 */
export function createBrowserUseViewerRateLimit(): RequestHandler {
  return rateLimit({
    windowMs: VIEWER_OPEN_WINDOW_MS,
    limit: VIEWER_OPEN_FAILURE_LIMIT,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: (req) => !VIEWER_OPEN_PATH_PATTERN.test(req.path || ''),
    // Counted per session and not per address. Behind a proxy all callers share one address,
    // so anybody could use up the attempts of everybody else. A session id is random and only
    // known to who opened it.
    keyGenerator: (req) => decodeOrNull(VIEWER_PATH_PATTERN.exec(req.path || '')?.[1] ?? '') ?? '',
    message: 'Too many attempts to open the Browser viewer. Wait a minute, then press Take control again.',
  });
}
