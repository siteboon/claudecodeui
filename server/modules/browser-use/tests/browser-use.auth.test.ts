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

test('Browser API authentication accepts the viewer cookie and nothing in the address', () => {
  const middleware = createBrowserUseApiAuthentication(
    () => {
      throw new Error('Application auth must not run for viewer assets.');
    },
    (sessionId, grant) => sessionId === 'session/id' && grant === 'viewer-grant',
    'viewer_cookie',
  );
  const isAccepted = (request: { path: string; query?: object; headers?: object }) => {
    let continued = false;
    middleware(
      { query: {}, headers: {}, ...request } as unknown as Request,
      createResponse().response,
      () => {
        continued = true;
      },
    );
    return continued;
  };

  const path = '/sessions/session%2Fid/viewer/app/ui.js';
  assert.equal(isAccepted({ path, headers: { cookie: 'unrelated=1; viewer_cookie=viewer-grant' } }), true);
  assert.equal(isAccepted({ path, query: { viewerToken: 'viewer-grant' } }), false);
  assert.equal(isAccepted({ path, headers: { cookie: 'viewer_cookie=%E0%A4%A' } }), false);
  // The ticket exchange has no cookie yet; its route checks the ticket.
  assert.equal(isAccepted({ path: '/sessions/session%2Fid/viewer/open' }), true);
  assert.equal(isAccepted({ path: '/sessions/session%2Fid/viewer/open/vnc.html' }), false);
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
      error: 'Browser viewer access has ended. Press Take control in the Co-browse tab to open it again.',
    });
  }
});

test('Browser viewer WebSocket authentication validates only the exact viewer path', () => {
  const authenticate = createBrowserUseViewerWebSocketAuthentication(
    (sessionId, grant) => sessionId === 'session/id' && grant === 'viewer-grant',
    'viewer_cookie',
  );
  const cookie = 'viewer_cookie=viewer-grant';
  const viewerPath = '/api/browser-use/sessions/session%2Fid/viewer/websockify';

  assert.equal(authenticate(viewerPath, cookie), true);
  assert.equal(authenticate(viewerPath, undefined), false);
  assert.equal(authenticate(viewerPath, 'viewer_cookie=%E0%A4%A'), false);
  assert.equal(authenticate('/api/browser-use/sessions/session%2Fid/viewer/vnc.html', cookie), false);
  assert.equal(authenticate('/api/browser-use/sessions/%E0%A4%A/viewer/websockify', cookie), false);
});

/** Serves the rate limit the way the server does, behind a proxy that sets X-Forwarded-For. */
async function withViewerRateLimitServer(
  run: (request: (path: string) => Promise<number>) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use('/api/browser-use', createBrowserUseViewerRateLimit(), (req, res) => {
    res.status(req.query.ticket === 'valid' ? 200 : 401).json({});
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    await run(async (path) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        headers: { 'x-forwarded-for': '203.0.113.7' },
      });
      await response.arrayBuffer();
      return response.status;
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const OPEN_PATH = '/api/browser-use/sessions/abc/viewer/open';

test('the Browser viewer rate limit stops a run of wrong tickets', async () => {
  await withViewerRateLimitServer(async (request) => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      assert.equal(await request(`${OPEN_PATH}?ticket=wrong`), 401);
    }
    assert.equal(await request(`${OPEN_PATH}?ticket=wrong`), 429);
  });
});

test('wrong tickets for one session do not lock another one, also behind a shared proxy', async () => {
  await withViewerRateLimitServer(async (request) => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await request(`${OPEN_PATH}?ticket=wrong`);
    }
    assert.equal(await request('/api/browser-use/sessions/other/viewer/open?ticket=valid'), 200);
    // Writing the same id in another way is no way around the limit.
    assert.equal(await request('/api/browser-use/sessions/%61bc/viewer/open?ticket=wrong'), 429);
  });
});

test('the Browser viewer rate limit leaves valid tickets and viewer files alone', async () => {
  await withViewerRateLimitServer(async (request) => {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      assert.equal(await request(`${OPEN_PATH}?ticket=valid`), 200);
    }

    // noVNC asks for dozens of files at once, so these must not be counted at all.
    const statuses = await Promise.all(
      Array.from({ length: 80 }, () => request('/api/browser-use/sessions/abc/viewer/app/ui.js')),
    );
    assert.deepEqual([...new Set(statuses)], [401]);
  });
});
