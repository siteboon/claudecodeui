import type { IncomingHttpHeaders } from 'node:http';
import { isIPv6 } from 'node:net';

import type { NextFunction, Request, Response } from 'express';

type RequestOriginValidator = (headers: IncomingHttpHeaders) => string | null;

const DEFAULT_ALLOWED_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/** Parses a Host header value, rejecting anything that is not only `host[:port]`. */
function parseHost(host: string, protocol = 'http:'): URL | null {
  if (!host || /[\s/\\?#@]/.test(host)) {
    return null;
  }
  try {
    return new URL(`${protocol}//${host}`);
  } catch {
    return null;
  }
}

function parseAllowedHosts(configuredHosts: string | undefined): Set<string> {
  const allowedHosts = new Set(DEFAULT_ALLOWED_HOSTS);
  for (const entry of (configuredHosts ?? '').split(',').map((host) => host.trim())) {
    if (!entry) {
      continue;
    }
    const host = isIPv6(entry) ? `[${entry}]` : entry;
    const hostname = parseHost(host)?.hostname;
    // A port, scheme or wildcard would silently never match, so refuse to start.
    if (!hostname || host.includes('*') || /:\d*$/.test(host)) {
      throw new Error(`DISABLE_AUTH_ALLOWED_HOSTS contains an invalid hostname: "${entry}". Use comma-separated hostnames without a scheme, port, path or wildcard.`);
    }
    allowedHosts.add(hostname);
  }
  return allowedHosts;
}

/**
 * Used by server startup while DISABLE_AUTH is on, for both HTTP requests and
 * every WebSocket upgrade. Without a login, any page open in the user's browser
 * could otherwise drive a loopback-only server.
 *
 * - Host must be an allowed name, which stops DNS rebinding.
 * - Origin, which browsers always send on WebSocket upgrades and cross-origin
 *   writes, must be the same host and port as Host.
 * - Requests without Origin (same-origin GETs, CLI clients) only need the Host.
 *
 * Forwarded headers are ignored, so the proxy must pass the public Host through.
 * Returns the reason a request is refused, or null when it is allowed.
 */
export function createRequestOriginValidator(configuredHosts: string | undefined): RequestOriginValidator {
  const allowedHosts = parseAllowedHosts(configuredHosts);

  return ({ host = '', origin }) => {
    const requestHost = parseHost(host);
    if (!requestHost || !allowedHosts.has(requestHost.hostname)) {
      return 'Host is not allowed while DISABLE_AUTH is on. Add its hostname to DISABLE_AUTH_ALLOWED_HOSTS and restart CloudCLI.';
    }
    if (origin === undefined) {
      return null;
    }

    let requestOrigin: URL;
    try {
      requestOrigin = new URL(origin);
    } catch {
      return 'Origin is not valid.';
    }
    // Parsing Host with the Origin's scheme drops that scheme's default port, so
    // `https://name` matches `Host: name:443` behind a TLS-terminating proxy.
    const isHttp = requestOrigin.protocol === 'http:' || requestOrigin.protocol === 'https:';
    if (
      !isHttp || requestOrigin.origin !== origin.toLowerCase() ||
      requestOrigin.host !== parseHost(host, requestOrigin.protocol)?.host
    ) {
      return 'Origin does not match Host.';
    }
    return null;
  };
}

/** Used by server startup to apply the request origin check before any HTTP route. */
export function createRequestOriginMiddleware(validateRequestOrigin: RequestOriginValidator) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const rejection = validateRequestOrigin(req.headers);
    if (rejection) {
      res.status(403).json({ success: false, error: { code: 'REQUEST_ORIGIN_REJECTED', message: rejection } });
      return;
    }
    next();
  };
}
