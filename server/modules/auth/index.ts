// authRoutes: used by the server entrypoint to mount public authentication endpoints.
export { authRoutes } from './auth.module.js';

// authenticateToken: used by the server entrypoint to protect authenticated API modules.
export { authenticateToken } from './auth.middleware.js';
// authenticateWebSocket: used by WebSocket setup to verify connection tokens.
export { authenticateWebSocket } from './auth.middleware.js';
// validateApiKey: used by the server entrypoint for optional API-wide key validation.
export { validateApiKey } from './auth.middleware.js';

// Used by server startup to reject a frontend built with a different auth mode.
export { validateFrontendAuthMode } from './services/auth-config.service.js';

// Used by server startup to check Host and Origin on HTTP and WebSocket requests while login is disabled.
export {
  createRequestOriginMiddleware,
  createRequestOriginValidator,
} from './services/request-origin.service.js';
