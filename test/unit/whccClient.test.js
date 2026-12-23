'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  WHCC_BASE_URLS,
  WHCC_API_VERSION,
  resolveWhccBaseUrl,
  createWhccClient
} = require('../../src/adapters/whcc/client');
const { ConfigurationError, ConnectorError } = require('../../src/contract/errors');

test('resolveWhccBaseUrl pins sandbox/live 2026-10 hosts and enforces override guardrails', () => {
  assert.equal(resolveWhccBaseUrl('test'), 'https://apis-stage.whcc.com/api');
  assert.equal(resolveWhccBaseUrl('live'), 'https://apis.whcc.com/api');
  assert.equal(WHCC_BASE_URLS.test, 'https://apis-stage.whcc.com/api');
  assert.equal(WHCC_BASE_URLS.live, 'https://apis.whcc.com/api');
  assert.equal(WHCC_API_VERSION, '2026-10');

  assert.equal(resolveWhccBaseUrl('test', 'http://127.0.0.1:9999/api/'), 'http://127.0.0.1:9999/api');
  assert.equal(resolveWhccBaseUrl('test', 'http://localhost:9999/api'), 'http://localhost:9999/api');

  assert.throws(() => resolveWhccBaseUrl('staging'), ConfigurationError);
  assert.throws(() => resolveWhccBaseUrl('test', 'http://mock.internal/api'), /loopback/);
  assert.throws(() => resolveWhccBaseUrl('test', 'https://mock.example/api?foo=1'), /query/);
  assert.throws(() => resolveWhccBaseUrl('test', 'https://mock.example/api#hash'), /fragment/);
  assert.throws(() => resolveWhccBaseUrl('test', 'https://apis.whcc.com/api'), /cross-pin/);
  assert.throws(() => resolveWhccBaseUrl('live', 'https://apis-stage.whcc.com/api'), /cross-pin/);
});

test('createWhccClient sends Bearer token + WHCC-API-Version, cancels 3xx, and redacts token before slicing', async () => {
  const token = 'sk_WHCC-SUPER-SECRET-TOKEN-999';
  let capturedHeaders = null;
  let capturedRedirect = null;
  let cancelled = false;

  const okClient = createWhccClient({
    mode: 'test',
    apiKey: token,
    fetchImpl: async (_url, opts) => {
      capturedHeaders = opts.headers;
      capturedRedirect = opts.redirect;
      return new Response(JSON.stringify({ accountId: 'whcc_123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const ok = await okClient.getAccount();
  assert.equal(ok.ok, true);
  assert.equal(capturedHeaders.authorization, `Bearer ${token}`);
  assert.equal(capturedHeaders['whcc-api-version'], '2026-10');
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
    () => redirectClient.getAccount(),
    (err) => err instanceof ConnectorError && err.code === 'WHCC_REDIRECT_REJECTED'
  );
  assert.equal(cancelled, true);

  const redactClient = createWhccClient({
    mode: 'test',
    apiKey: token,
    fetchImpl: async () => new Response(`${'x'.repeat(495)}${token}end`, { status: 500 })
  });
  const res = await redactClient.getAccount();
  assert.equal(res.text.includes('WHCC-SUPER-SECRET'), false);
  assert.ok(res.text.length <= 500);
});

test('createWhccClient enforces timeout across both headers and body read', async () => {
  const keepAlive = setInterval(() => {}, 50);
  try {
    const bodyTimeoutClient = createWhccClient({
      mode: 'test',
      apiKey: 'sk_test_timeout',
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
      () => bodyTimeoutClient.getAccount(),
      (err) => err instanceof ConnectorError && err.code === 'WHCC_TIMEOUT' && err.statusCode === 504
    );
  } finally {
    clearInterval(keepAlive);
  }
});

test('createWhccClient enforces response byte cap and rejects invalid JSON on 2xx', async () => {
  const oversizedClient = createWhccClient({
    mode: 'test',
    apiKey: 'sk_test_cap',
    maxResponseBytes: 1024,
    fetchImpl: async () => new Response('x'.repeat(2048), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  await assert.rejects(
    () => oversizedClient.getAccount(),
    (err) => err instanceof ConnectorError && err.code === 'WHCC_RESPONSE_TOO_LARGE' && err.statusCode === 502
  );

  const badJsonClient = createWhccClient({
    mode: 'test',
    apiKey: 'sk_test_badjson',
    fetchImpl: async () => new Response('{not-json', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  });
  await assert.rejects(
    () => badJsonClient.getAccount(),
    (err) => err instanceof ConnectorError && err.code === 'WHCC_INVALID_RESPONSE' && err.statusCode === 502
  );
});
