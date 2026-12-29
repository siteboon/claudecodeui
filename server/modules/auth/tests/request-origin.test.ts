import assert from 'node:assert/strict';
import test from 'node:test';

import { createRequestOriginValidator } from '../services/request-origin.service.js';

const accepts = (host: string | undefined, origin?: string, configuredHosts?: string) =>
  createRequestOriginValidator(configuredHosts)({ host, origin }) === null;

test('loopback names are accepted on any port with the same origin or no origin', () => {
  for (const host of ['localhost', 'localhost:3001', '127.0.0.1:3001', '[::1]', '[::1]:3001', 'LOCALHOST:3001']) {
    assert.equal(accepts(host), true, host);
    assert.equal(accepts(host, `http://${host.toLowerCase()}`), true, host);
  }
});

test('an origin other than the requested host is rejected', () => {
  for (const origin of [
    'https://evil.example',
    'http://localhost.evil.example:3001',
    'http://localhost:8080',
    'http://localhost',
    'http://127.0.0.1:3001',
  ]) {
    assert.equal(accepts('localhost:3001', origin), false, origin);
  }
});

test('null, malformed and non-HTTP origins are rejected', () => {
  for (const origin of [
    'null',
    '',
    'localhost:3001',
    'http://',
    'http://localhost:3001/path',
    'http://user@localhost:3001',
    'http://localhost:3001 http://evil.example',
    'ws://localhost:3001',
    'chrome-extension://localhost:3001',
  ]) {
    assert.equal(accepts('localhost:3001', origin), false, origin);
  }
});

test('an unlisted or malformed host is rejected even when the origin matches it', () => {
  assert.equal(accepts('rebind.example:3001', 'http://rebind.example:3001'), false);
  for (const host of [
    undefined, '', 'rebind.example', '192.168.1.20:3001', '0.0.0.0:3001', 'localhost.evil.example',
    'localhost@evil.example', 'evil.example#localhost', 'localhost/evil', 'localhost:99999', '::1',
  ]) {
    assert.equal(accepts(host), false, String(host));
  }
});

test('configured hosts are added to the loopback defaults', () => {
  const configured = ' CloudCLI.example.com, fd00::1 ,192.168.1.20,';
  assert.equal(accepts('cloudcli.example.com', 'https://cloudcli.example.com', configured), true);
  // A TLS-terminating proxy may forward the default port explicitly.
  assert.equal(accepts('cloudcli.example.com:443', 'https://cloudcli.example.com', configured), true);
  assert.equal(accepts('[fd00::1]:3001', 'http://[fd00::1]:3001', configured), true);
  assert.equal(accepts('192.168.1.20:3001', undefined, configured), true);
  assert.equal(accepts('localhost:3001', undefined, configured), true);
  assert.equal(accepts('cloudcli.example.com', 'https://evil.example', configured), false);
  assert.equal(accepts('localhost', 'https://cloudcli.example.com', configured), false);
  assert.equal(accepts('other.example.com', undefined, configured), false);
});

test('configured hosts that could never match are refused at startup', () => {
  for (const entry of ['https://a.example', 'a.example:3001', '[::1]:3001', '*', '*.example.com', 'a.example/path', 'a b']) {
    assert.throws(() => createRequestOriginValidator(entry), /DISABLE_AUTH_ALLOWED_HOSTS/, entry);
  }
});
