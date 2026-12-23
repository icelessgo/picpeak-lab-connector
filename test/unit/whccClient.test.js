'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  WHCC_BASE_URLS,
  resolveWhccBaseUrl,
  createWhccClient
} = require('../../src/adapters/whcc/client');
const { ConfigurationError, ConnectorError } = require('../../src/contract/errors');

test('resolveWhccBaseUrl pins sandbox/live and enforces override guardrails', () => {
  assert.equal(resolveWhccBaseUrl('test'), 'https://sandbox.apps.whcc.com/api');
  assert.equal(resolveWhccBaseUrl('live'), 'https://apps.whcc.com/api');
  assert.equal(WHCC_BASE_URLS.test, 'https://sandbox.apps.whcc.com/api');
  assert.equal(WHCC_BASE_URLS.live, 'https://apps.whcc.com/api');

  assert.equal(resolveWhccBaseUrl('test', 'http://127.0.0.1:9999/api/'), 'http://127.0.0.1:9999/api');
  assert.equal(resolveWhccBaseUrl('test', 'http://localhost:9999/api'), 'http://localhost:9999/api');

  assert.throws(() => resolveWhccBaseUrl('staging'), ConfigurationError);
  assert.throws(() => resolveWhccBaseUrl('test', 'http://mock.internal/api'), /loopback/);
  assert.throws(() => resolveWhccBaseUrl('test', 'https://mock.example/api?foo=1'), /query/);
  assert.throws(() => resolveWhccBaseUrl('test', 'https://mock.example/api#hash'), /fragment/);
  assert.throws(() => resolveWhccBaseUrl('test', 'https://apps.whcc.com/api'), /cross-pin/);
  assert.throws(() => resolveWhccBaseUrl('live', 'https://sandbox.apps.whcc.com/api'), /cross-pin/);
});

test('createWhccClient sends Bearer token, cancels 3xx redirects, and redacts token before slicing', async () => {
  const token = 'WHCC-SUPER-SECRET-TOKEN-999';
  let capturedAuth = null;
  let capturedRedirect = null;
  let cancelled = false;

  const okClient = createWhccClient({
    mode: 'test',
    apiKey: token,
    fetchImpl: async (_url, opts) => {
      capturedAuth = opts.headers.authorization;
      capturedRedirect = opts.redirect;
      return new Response(JSON.stringify({ products: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const ok = await okClient.probeCatalog();
  assert.equal(ok.ok, true);
  assert.equal(capturedAuth, `Bearer ${token}`);
  assert.equal(capturedRedirect, 'manual');

  const redirectClient = createWhccClient({
    mode: 'live',
    apiKey: token,
    fetchImpl: async () => ({
      status: 302,
      body: { cancel: async () => { cancelled = true; } }
    })
  });
  await assert.rejects(
    () => redirectClient.probeCatalog(),
    (err) => err instanceof ConnectorError && err.code === 'WHCC_REDIRECT_REJECTED'
  );
  assert.equal(cancelled, true);

  const redactClient = createWhccClient({
    mode: 'test',
    apiKey: token,
    fetchImpl: async () => new Response(`${'x'.repeat(495)}${token}end`, { status: 500 })
  });
  const res = await redactClient.probeCatalog();
  assert.equal(res.text.includes('WHCC-SUPER-SECRET'), false);
  assert.ok(res.text.length <= 500);
});

test('createWhccClient enforces timeout across both headers and body read', async () => {
  // Production client timers call .unref(), so keep the event loop alive while fake fetch waits on signal.
  const keepAlive = setInterval(() => {}, 50);
  try {
    const bodyTimeoutClient = createWhccClient({
      mode: 'test',
      apiKey: 'whcc-token',
      timeoutMs: 250,
      fetchImpl: async (_url, opts) => {
        const body = new ReadableStream({
          start(controller) {
            opts.signal.addEventListener('abort', () => controller.error(opts.signal.reason));
          }
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      }
    });
    await assert.rejects(
      () => bodyTimeoutClient.probeCatalog(),
      (err) => err instanceof ConnectorError && err.code === 'WHCC_TIMEOUT' && err.statusCode === 504
    );
  } finally {
    clearInterval(keepAlive);
  }
});

test('createWhccClient enforces response byte cap and rejects invalid JSON on 2xx', async () => {
  const oversizedClient = createWhccClient({
    mode: 'test',
    apiKey: 'whcc-token',
    maxResponseBytes: 1024,
    fetchImpl: async () => new Response('x'.repeat(2048), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  await assert.rejects(
    () => oversizedClient.probeCatalog(),
    (err) => err instanceof ConnectorError && err.code === 'WHCC_RESPONSE_TOO_LARGE' && err.statusCode === 502
  );

  const badJsonClient = createWhccClient({
    mode: 'test',
    apiKey: 'whcc-token',
    fetchImpl: async () => new Response('{not-json', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  await assert.rejects(
    () => badJsonClient.probeCatalog(),
    (err) => err instanceof ConnectorError && err.code === 'WHCC_INVALID_RESPONSE' && err.statusCode === 502
  );
});
