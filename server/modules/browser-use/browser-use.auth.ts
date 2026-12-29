import type { RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';

type ValidateViewerToken = (
  sessionId: string,
  token: string | null | undefined,
) => boolean;

/** Viewer assets live under this path and are the only routes a bare token opens. */
const VIEWER_PATH_PATTERN = /^\/sessions\/([^/]+)\/viewer(?:\/|$)/;

/**
 * How many rejected viewer-token attempts one caller may make per window.
 * Loading noVNC pulls dozens of assets, so only rejected requests count: a
 * browser that holds a valid token never approaches the limit, while guessing
 * tokens runs out after {@link VIEWER_TOKEN_ATTEMPT_LIMIT} tries.
 */
const VIEWER_TOKEN_ATTEMPT_WINDOW_MS = 60_000;
const VIEWER_TOKEN_ATTEMPT_LIMIT = 30;

function decodePathSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function readCookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null;

  const prefix = `${name}=`;
  const cookie = header
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  if (!cookie) return null;

  return decodePathSegment(cookie.slice(prefix.length));
}

function readQueryToken(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Creates the Browser API authentication middleware consumed by the server
 * composition root. Viewer assets accept only a session-scoped viewer token;
 * every other Browser API route delegates to the normal application auth.
 */
export function createBrowserUseApiAuthentication(
  authenticateToken: RequestHandler,
  validateViewerToken: ValidateViewerToken,
  viewerCookieName: string,
): RequestHandler {
  return (req, res, next) => {
    const match = VIEWER_PATH_PATTERN.exec(req.path || '');
    if (!match) {
      return authenticateToken(req, res, next);
    }

    const sessionId = decodePathSegment(match[1]);
    const token = readQueryToken(req.query.viewerToken)
      ?? readCookieValue(req.headers.cookie, viewerCookieName);
    if (sessionId && validateViewerToken(sessionId, token)) {
      next();
      return;
    }

    res.status(401).json({
      error: 'Browser viewer access requires a valid session token.',
    });
  };
}

/**
 * Creates the Browser viewer upgrade validator consumed by the WebSocket
 * composition root. Only the exact noVNC websockify path is eligible.
 */
export function createBrowserUseViewerWebSocketAuthentication(
  validateViewerToken: ValidateViewerToken,
): (pathname: string, token: string | null) => boolean {
  return (pathname, token) => {
    const match =
      /^\/api\/browser-use\/sessions\/([^/]+)\/viewer\/websockify$/.exec(pathname);
    const sessionId = match ? decodePathSegment(match[1]) : null;
    return Boolean(sessionId && validateViewerToken(sessionId, token));
  };
}

/**
 * Creates the rate limit the server composition root puts in front of the
 * Browser API. A viewer token is a bearer secret in a URL, so the one request
 * shape worth limiting is a *failed* attempt to present one; everything else
 * on this router is already behind application auth and is left alone.
 */
export function createBrowserUseViewerRateLimit(): RequestHandler {
  return rateLimit({
    windowMs: VIEWER_TOKEN_ATTEMPT_WINDOW_MS,
    limit: VIEWER_TOKEN_ATTEMPT_LIMIT,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: (req) => !VIEWER_PATH_PATTERN.test(req.path || ''),
    message: {
      error: 'Too many Browser viewer attempts. Wait a minute and open the viewer link again.',
    },
  });
}
