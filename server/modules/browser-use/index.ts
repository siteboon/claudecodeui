// The Browser service itself is not exported here. It loads every agent provider, and this
// file is also imported where only the small pieces below are wanted (the CLI start-up
// check, WebSocket authentication). The server entry file imports the service directly.

// readViewerSocketSessionId: used by the websocket module to route the live view's connection.
// VIEWER_COOKIE_NAME: used by the server composition root to read the scoped viewer cookie.
export { readViewerSocketSessionId, VIEWER_COOKIE_NAME } from './browser-use.viewer.js';

// createBrowserUseApiAuthentication: used by the server composition root to protect Browser APIs.
// createBrowserUseViewerRateLimit: used by the same root to limit wrong viewer tickets.
// createBrowserUseViewerWebSocketAuthentication: used by WebSocket setup to validate viewer upgrades.
export {
  createBrowserUseApiAuthentication,
  createBrowserUseViewerRateLimit,
  createBrowserUseViewerWebSocketAuthentication,
} from './browser-use.auth.js';

/**
 * Lazily starts the Browser Use MCP stdio entrypoint. Keeping this import lazy
 * ensures the entrypoint loads environment configuration before its runtime is
 * evaluated.
 */
export async function startBrowserUseMcp(): Promise<void> {
  await import('./browser-use-mcp.js');
}

// getBrowserUseRuntime: used by Browser Use services and environment-mode regression coverage.
export { getBrowserUseRuntime } from './browser-use-runtime.js';
