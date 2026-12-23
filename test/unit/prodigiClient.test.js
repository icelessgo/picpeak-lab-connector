'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PRODIGI_V5_BASE_URL,
  assertProdigiV5KeyPrefix,
  resolveProdigiBaseUrl,
  redactSecret,
  createProdigiClient
} = require('../../src/adapters/prodigi/client');
const { ConfigurationError, ConnectorError, ModeMismatchError, UnauthorizedError } = require('../../src/contract/errors');

test('resolveProdigiBaseUrl uses unified v5 base URL and enforces override guardrails', () => {
  assert.equal(resolveProdigiBaseUrl('test'), 'https://api.prodigi.com/v5');
  assert.equal(resolveProdigiBaseUrl('live'), 'https://api.prodigi.com/v5');
  assert.equal(PRODIGI_V5_BASE_URL, 'https://api.prodigi.com/v5');

  assert.equal(resolveProdigiBaseUrl('test', 'http://127.0.0.1:9999/v5/'), 'http://127.0.0.1:9999/v5');
  assert.equal(resolveProdigiBaseUrl('test', 'http://localhost:9999/v5'), 'http://localhost:9999/v5');
  assert.equal(resolveProdigiBaseUrl('test', 'http://[::1]:9999/v5'), 'http://[::1]:9999/v5');

  assert.throws(() => resolveProdigiBaseUrl('staging'), ConfigurationError);
  assert.throws(() => resolveProdigiBaseUrl('test', 'http://mock.internal/v5'), /loopback/);
  assert.throws(() => resolveProdigiBaseUrl('test', 'https://mock.example/v5?foo=1'), /query/);
  assert.throws(() => resolveProdigiBaseUrl('test', 'https://mock.example/v5#frag'), /fragment/);
  assert.throws(() => resolveProdigiBaseUrl('test', 'https://api.prodigi.com/v4.0'), /cross-pin/);
  assert.throws(() => resolveProdigiBaseUrl('live', 'https://api.sandbox.prodigi.com/v4.0'), /cross-pin/);
});

test('assertProdigiV5KeyPrefix catches swapped sandbox_/live_ keys and missing prefix immediately', () => {
  assert.equal(assertProdigiV5KeyPrefix('test', 'sandbox_abc'), 'sandbox_abc');
  assert.equal(assertProdigiV5KeyPrefix('live', 'live_xyz'), 'live_xyz');

  assert.throws(
    () => assertProdigiV5KeyPrefix('test', 'live_xyz'),
    (err) => err instanceof ModeMismatchError && err.code === 'MODE_MISMATCH' && /LIVE/.test(err.message) && !err.message.includes('live_xyz')
  );
  assert.throws(
    () => assertProdigiV5KeyPrefix('live', 'sandbox_abc'),
    (err) => err instanceof ModeMismatchError && err.code === 'MODE_MISMATCH' && /SANDBOX/.test(err.message) && !err.message.includes('sandbox_abc')
  );
  assert.throws(
    () => assertProdigiV5KeyPrefix('test', 'bare-uuid-without-prefix'),
    (err) => err instanceof UnauthorizedError && err.code === 'INVALID_API_KEY' && /sandbox_/.test(err.message)
  );
});

test('createProdigiClient sends X-API-Key to v5, cancels 3xx, and redacts key before slicing', async () => {
  const secretKey = 'sandbox_SUPER-SECRET-PRODIGI-KEY-98765';
  let capturedUrl = null;
  let capturedOptions = null;
  let cancelled = false;

  const okClient = createProdigiClient({
    mode: 'test',
    apiKey: secretKey,
    fetchImpl: async (url, opts) => {
      capturedUrl = url;
      capturedOptions = opts;
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const okRes = await okClient.listOrders({ limit: 1 });
  assert.equal(okRes.ok, true);
  assert.equal(capturedUrl, 'https://api.prodigi.com/v5/orders?limit=1');
  assert.equal(capturedOptions.headers['x-api-key'], secretKey);
  assert.equal(capturedOptions.redirect, 'manual');

  const redirectClient = createProdigiClient({
    mode: 'live',
    apiKey: secretKey,
    fetchImpl: async () => ({
      status: 302,
      body: { cancel: async () => { cancelled = true; } }
    })
  });
  await assert.rejects(
    () => redirectClient.listOrders({ limit: 1 }),
    (err) => err instanceof ConnectorError && err.code === 'PRODIGI_REDIRECT_REJECTED'
  );
  assert.equal(cancelled, true);

  const redactClient = createProdigiClient({
    mode: 'test',
    apiKey: secretKey,
    fetchImpl: async () => new Response(`${'a'.repeat(495)}${secretKey}tail`, { status: 500 })
  });
  const res = await redactClient.listOrders({ limit: 1 });
  assert.equal(res.text.includes('SUPER-SECRET-PRODIGI'), false);
  assert.ok(res.text.length <= 500);
  assert.equal(redactSecret(`boom ${secretKey}`, secretKey), 'boom [REDACTED]');
});

test('createProdigiClient enforces bounded timeout across headers and body read', async () => {
  const keepAlive = setInterval(() => {}, 50);
  try {
    const client = createProdigiClient({
      mode: 'test',
      apiKey: 'sandbox_timeout_test',
      timeoutMs: 250,
      fetchImpl: async (_url, opts) => new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
      })
    });
    await assert.rejects(
      () => client.listOrders({ limit: 1 }),
      (err) => err instanceof ConnectorError && err.code === 'PRODIGI_TIMEOUT' && err.statusCode === 504
    );

    const bodyTimeoutClient = createProdigiClient({
      mode: 'test',
      apiKey: 'sandbox_timeout_test',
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
      () => bodyTimeoutClient.listOrders({ limit: 1 }),
      (err) => err instanceof ConnectorError && err.code === 'PRODIGI_TIMEOUT' && err.statusCode === 504
    );
  } finally {
    clearInterval(keepAlive);
  }
});
