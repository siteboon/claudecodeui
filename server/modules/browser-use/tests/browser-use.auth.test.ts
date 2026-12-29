import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import express from 'express';
import type { Request, RequestHandler, Response } from 'express';

import {
  createBrowserUseApiAuthentication,
  createBrowserUseViewerRateLimit,
  createBrowserUseViewerWebSocketAuthentication,
} from '../browser-use.auth.js';

function createResponse() {
  let statusCode = 200;
  let responseBody: unknown;
  const response = {
    status(code: number) {
      statusCode = code;
      return response;
    },
    json(body: unknown) {
      responseBody = body;
      return response;
    },
  };
  return {
    response: response as unknown as Response,
    getStatusCode: () => statusCode,
    getBody: () => responseBody,
  };
}

test('Browser API authentication delegates non-viewer routes to application auth', () => {
  let delegated = false;
  const applicationAuth: RequestHandler = (_req, _res, next) => {
    delegated = true;
    next();
  };
  const middleware = createBrowserUseApiAuthentication(
    applicationAuth,
    () => false,
    'viewer_cookie',
  );
  let continued = false;

  middleware(
    { path: '/settings', query: {}, headers: {} } as Request,
    createResponse().response,
    () => {
      continued = true;
    },
  );

  assert.equal(delegated, true);
  assert.equal(continued, true);
});

test('Browser API authentication accepts viewer tokens from query or scoped cookie', () => {
  const acceptedTokens: Array<string | null | undefined> = [];
  const middleware = createBrowserUseApiAuthentication(
    () => {
      throw new Error('Application auth must not run for viewer assets.');
    },
    (sessionId, token) => {
      acceptedTokens.push(token);
      return sessionId === 'session/id' && token === 'viewer-token';
    },
    'viewer_cookie',
  );

  for (const request of [
    {
      path: '/sessions/session%2Fid/viewer/vnc.html',
      query: { viewerToken: 'viewer-token' },
      headers: {},
    },
    {
      path: '/sessions/session%2Fid/viewer/app/ui.js',
      query: {},
      headers: { cookie: 'unrelated=1; viewer_cookie=viewer-token' },
    },
  ]) {
    let continued = false;
    middleware(
      request as unknown as Request,
      createResponse().response,
      () => {
        continued = true;
      },
    );
    assert.equal(continued, true);
  }

  assert.deepEqual(acceptedTokens, ['viewer-token', 'viewer-token']);
});

test('Browser API authentication rejects invalid and malformed viewer credentials', () => {
  const middleware = createBrowserUseApiAuthentication(
    () => {
      throw new Error('Application auth must not run for viewer assets.');
    },
    () => false,
    'viewer_cookie',
  );

  for (const path of [
    '/sessions/unknown/viewer/vnc.html',
    '/sessions/%E0%A4%A/viewer/vnc.html',
  ]) {
    const result = createResponse();
    let continued = false;
    middleware(
      { path, query: {}, headers: {} } as Request,
      result.response,
      () => {
        continued = true;
      },
    );
    assert.equal(continued, false);
    assert.equal(result.getStatusCode(), 401);
    assert.deepEqual(result.getBody(), {
      error: 'Browser viewer access requires a valid session token.',
    });
  }
});

test('Browser viewer WebSocket authentication validates only the exact viewer path', () => {
  const authenticate = createBrowserUseViewerWebSocketAuthentication(
    (sessionId, token) => sessionId === 'session/id' && token === 'viewer-token',
  );

  assert.equal(
    authenticate(
      '/api/browser-use/sessions/session%2Fid/viewer/websockify',
      'viewer-token',
    ),
    true,
  );
  assert.equal(
    authenticate('/api/browser-use/sessions/session%2Fid/viewer/vnc.html', 'viewer-token'),
    false,
  );
  assert.equal(
    authenticate('/api/browser-use/sessions/%E0%A4%A/viewer/websockify', 'viewer-token'),
    false,
  );
});

/**
 * Serves the rate limit the way the server does, so the assertions below see
 * the same request path, status codes and per-IP counters production sees.
 */
async function withViewerRateLimitServer(
  run: (request: (path: string) => Promise<number>) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use('/api/browser-use', createBrowserUseViewerRateLimit(), (req, res) => {
    // Stands in for the real middleware: a token is only accepted when present.
    res.status(req.query.viewerToken === 'viewer-token' ? 200 : 401).json({});
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    await run(async (path) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`);
      await response.arrayBuffer();
      return response.status;
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('the Browser viewer rate limit stops a run of rejected tokens', async () => {
  await withViewerRateLimitServer(async (request) => {
    const statuses = new Set<number>();
    for (let attempt = 0; attempt < 30; attempt += 1) {
      statuses.add(await request('/api/browser-use/sessions/abc/viewer/vnc.html'));
    }

    assert.deepEqual([...statuses], [401], 'the first 30 attempts answer 401, not 429');
    assert.equal(
      await request('/api/browser-use/sessions/abc/viewer/vnc.html'),
      429,
      'the 31st rejected attempt is rate limited',
    );
  });
});

test('the Browser viewer rate limit leaves accepted tokens and other routes alone', async () => {
  await withViewerRateLimitServer(async (request) => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      assert.equal(
        await request('/api/browser-use/sessions/abc/viewer/app/ui.js?viewerToken=viewer-token'),
        200,
        'loading viewer assets with a valid token never hits the limit',
      );
    }

    // /status and /sessions carry application auth, so they are skipped entirely.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      assert.equal(await request('/api/browser-use/status'), 401);
    }
  });
});
