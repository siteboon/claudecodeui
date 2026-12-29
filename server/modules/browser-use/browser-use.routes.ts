import express from 'express';
import type { Response } from 'express';

import { browserUseService } from '@/modules/browser-use/browser-use.service.js';
import {
  getViewerBasePath,
  getViewerPageUrl,
  VIEWER_COOKIE_NAME,
  VIEWER_TOKEN_TTL_MS,
} from '@/modules/browser-use/browser-use.viewer.js';

const router = express.Router();

/**
 * Stable machine-readable error codes for the browser-use API.
 *
 * The server always replies with the structured envelope used by AppError
 * (`{ success: false, error: { code, message, details } }`). Clients map
 * `code` to localized copy; `message` is an English fallback and `details`
 * may carry the underlying error text for diagnostics.
 */
const BROWSER_USE_ERROR_CODES = {
  STATUS_LOAD_FAILED: 'BROWSER_USE_STATUS_LOAD_FAILED',
  SETTINGS_LOAD_FAILED: 'BROWSER_USE_SETTINGS_LOAD_FAILED',
  SETTINGS_SAVE_FAILED: 'BROWSER_USE_SETTINGS_SAVE_FAILED',
  RUNTIME_INSTALL_FAILED: 'BROWSER_USE_RUNTIME_INSTALL_FAILED',
  SESSIONS_LOAD_FAILED: 'BROWSER_USE_SESSIONS_LOAD_FAILED',
  SESSION_STOP_FAILED: 'BROWSER_USE_SESSION_STOP_FAILED',
  SESSION_DELETE_FAILED: 'BROWSER_USE_SESSION_DELETE_FAILED',
  SESSION_INPUT_FAILED: 'BROWSER_USE_SESSION_INPUT_FAILED',
  SESSION_VIEWER_FAILED: 'BROWSER_USE_SESSION_VIEWER_FAILED',
} as const;

function sendError(
  res: Response,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): void {
  res.status(statusCode).json({
    success: false,
    error: {
      code,
      message,
      details,
    },
  });
}

function readParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] || '' : value || '';
}

const SAFE_VIEWER_ROOT_FILES = new Set(['vnc.html', 'favicon.ico', 'manifest.json']);
const SAFE_VIEWER_ROOT_DIRS = new Set(['app', 'core', 'vendor', 'assets', 'images', 'utils']);

function isSafeViewerPath(viewerPath: string): boolean {
  if (!viewerPath || viewerPath.startsWith('/') || viewerPath.includes('..') || viewerPath.includes('\\')) {
    return false;
  }

  if (!/^[A-Za-z0-9][A-Za-z0-9._~/-]*$/.test(viewerPath)) {
    return false;
  }

  if (SAFE_VIEWER_ROOT_FILES.has(viewerPath)) {
    return true;
  }

  const [rootDir] = viewerPath.split('/');
  return Boolean(rootDir && SAFE_VIEWER_ROOT_DIRS.has(rootDir));
}

function isSecureRequest(req: express.Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return req.secure || forwardedProto === 'https';
}

router.get('/status', async (_req, res) => {
  try {
    res.json({ success: true, data: await browserUseService.getStatus() });
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.STATUS_LOAD_FAILED,
      'Failed to load Browser status.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.get('/settings', async (_req, res) => {
  try {
    res.json({ success: true, data: { settings: await browserUseService.getSettings() } });
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.SETTINGS_LOAD_FAILED,
      'Failed to load Browser settings.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.put('/settings', async (req, res) => {
  try {
    const settings = await browserUseService.updateSettings(req.body || {});
    res.json({ success: true, data: { settings } });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SETTINGS_SAVE_FAILED,
      'Failed to save Browser settings.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/runtime/install', async (_req, res) => {
  try {
    const result = await browserUseService.installRuntime();
    if (result.success) {
      res.json({ success: true, data: result });
      return;
    }
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.RUNTIME_INSTALL_FAILED,
      'Failed to install Browser runtime.',
      result.message,
    );
  } catch (error) {
    sendError(
      res,
      500,
      BROWSER_USE_ERROR_CODES.RUNTIME_INSTALL_FAILED,
      'Failed to install Browser runtime.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.get('/sessions', async (_req, res) => {
  try {
    res.json({ success: true, data: { sessions: await browserUseService.listSessions() } });
  } catch (error) {
    sendError(
      res,
      401,
      BROWSER_USE_ERROR_CODES.SESSIONS_LOAD_FAILED,
      'Failed to list browser sessions.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/viewer-ticket', (req, res) => {
  try {
    const url = browserUseService.createViewerLink(readParam(req.params.sessionId));
    res.setHeader('cache-control', 'no-store');
    res.json({ success: true, data: { url } });
  } catch (error) {
    sendError(
      res,
      404,
      BROWSER_USE_ERROR_CODES.SESSION_VIEWER_FAILED,
      'Failed to open the Browser viewer.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

// Swaps the one-time ticket for the viewer cookie, then moves on to an address without a secret.
router.get('/sessions/:sessionId/viewer/open', (req, res) => {
  const sessionId = readParam(req.params.sessionId);
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
  const grant = ticket ? browserUseService.redeemViewerTicket(sessionId, ticket) : null;
  res.setHeader('cache-control', 'no-store');
  res.setHeader('referrer-policy', 'no-referrer');
  if (!grant) {
    res.status(401).type('text/plain').send(
      'This viewer link was already used or has expired. Press Take control in the Co-browse tab to get a new one.',
    );
    return;
  }

  res.cookie(VIEWER_COOKIE_NAME, grant, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(req),
    maxAge: VIEWER_TOKEN_TTL_MS,
    path: getViewerBasePath(sessionId),
  });
  res.redirect(303, getViewerPageUrl(sessionId));
});

router.get('/sessions/:sessionId/viewer/*', async (req, res) => {
  try {
    const sessionId = readParam(req.params.sessionId);
    const originalPath = req.originalUrl.split('?')[0] || '';
    const viewerMarker = `/sessions/${sessionId}/viewer/`;
    const markerIndex = originalPath.indexOf(viewerMarker);
    const rawViewerPath = markerIndex >= 0 ? originalPath.slice(markerIndex + viewerMarker.length) : 'vnc.html';
    const viewerPath = decodeURIComponent(rawViewerPath).replace(/^\/+/, '') || 'vnc.html';
    if (!isSafeViewerPath(viewerPath)) {
      res.status(400).json({ success: false, error: 'Invalid Browser viewer path.' });
      return;
    }

    const port = browserUseService.getViewerPort(sessionId);
    const upstream = await fetch(`http://127.0.0.1:${port}/${viewerPath}`, {
      headers: {
        accept: String(req.headers.accept || '*/*'),
      },
    });
    const contentType = upstream.headers.get('content-type');
    if (contentType) {
      res.setHeader('content-type', contentType);
    }
    const cacheControl = viewerPath === 'vnc.html' ? 'no-store' : 'public, max-age=3600';
    res.setHeader('cache-control', cacheControl);
    res.status(upstream.status);
    const body = Buffer.from(await upstream.arrayBuffer());
    res.send(body);
  } catch (error) {
    res.status(404).json({
      success: false,
      error: error instanceof Error ? error.message : 'Browser viewer is not available.',
    });
  }
});

router.post('/sessions/:sessionId/stop', async (req, res) => {
  try {
    const result = await browserUseService.stopSession(readParam(req.params.sessionId));
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_STOP_FAILED,
      'Failed to stop browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.post('/sessions/:sessionId/input', async (req, res) => {
  try {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    let input: Parameters<typeof browserUseService.userInput>[1];
    if (body.type === 'click' && Number.isFinite(body.x) && Number.isFinite(body.y)) {
      input = { type: 'click', x: Number(body.x), y: Number(body.y) };
    } else if (body.type === 'text' && typeof body.text === 'string' && body.text.length > 0 && body.text.length <= 2000) {
      input = { type: 'text', text: body.text };
    } else if (body.type === 'key' && typeof body.key === 'string' && body.key.length > 0 && body.key.length <= 32) {
      input = { type: 'key', key: body.key };
    } else {
      sendError(res, 400, BROWSER_USE_ERROR_CODES.SESSION_INPUT_FAILED, 'Invalid browser input.');
      return;
    }
    const session = await browserUseService.userInput(readParam(req.params.sessionId), input);
    res.json({ success: true, data: { session } });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_INPUT_FAILED,
      'Failed to send input to browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

router.delete('/sessions/:sessionId', async (req, res) => {
  try {
    const result = await browserUseService.deleteSession(readParam(req.params.sessionId));
    res.json({ success: true, data: result });
  } catch (error) {
    sendError(
      res,
      400,
      BROWSER_USE_ERROR_CODES.SESSION_DELETE_FAILED,
      'Failed to delete browser session.',
      error instanceof Error ? error.message : undefined,
    );
  }
});

export default router;
