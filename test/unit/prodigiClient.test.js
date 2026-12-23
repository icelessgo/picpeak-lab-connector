'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PRODIGI_BASE_URLS,
  resolveProdigiBaseUrl,
  redactSecret,
  createProdigiClient
} = require('../../src/adapters/prodigi/client');
const { ConfigurationError, ConnectorError } = require('../../src/contract/errors');

test('resolveProdigiBaseUrl pins test to sandbox and live to production', () => {
  assert.equal(resolveProdigiBaseUrl('test'), 'https://api.sandbox.prodigi.com/v4.0');
  assert.equal(resolveProdigiBaseUrl('live'), 'https://api.prodigi.com/v4.0');
  assert.equal(PRODIGI_BASE_URLS.test, 'https://api.sandbox.prodigi.com/v4.0');
  assert.equal(PRODIGI_BASE_URLS.live, 'https://api.prodigi.com/v4.0');

  assert.equal(
    resolveProdigiBaseUrl('test', 'http://127.0.0.1:9999/v4.0/'),
    'http://127.0.0.1:9999/v4.0'
  );
  assert.throws(
    () => resolveProdigiBaseUrl('staging'),
    ConfigurationError
  );
  assert.throws(
    () => resolveProdigiBaseUrl('test', 'ftp://bad.example/v4.0'),
    ConfigurationError
  );
  assert.throws(
    () => resolveProdigiBaseUrl('test', 'https://user:pass@bad.example/v4.0'),
    ConfigurationError
  );
});

test('createProdigiClient sends X-API-Key, rejects redirects, and redacts API key from errors', async () => {
  const secretKey = 'super-secret-prodigi-key-xyz';
  let capturedUrl = null;
  let capturedOptions = null;

  const okClient = createProdigiClient({
    mode: 'test',
    apiKey: secretKey,
    fetchImpl: async (url, opts) => {
      capturedUrl = url;
      capturedOptions = opts;
      return new Response(JSON.stringify({ outcome: 'Ok', orders: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });

  const okRes = await okClient.listOrders({ top: 1 });
  assert.equal(okRes.ok, true);
  assert.equal(capturedUrl, 'https://api.sandbox.prodigi.com/v4.0/Orders?top=1');
  assert.equal(capturedOptions.headers['x-api-key'], secretKey);
  assert.equal(capturedOptions.redirect, 'manual');

  const redirectClient = createProdigiClient({
    mode: 'live',
    apiKey: secretKey,
    fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://evil.example' } })
  });
  await assert.rejects(
    () => redirectClient.listOrders({ top: 1 }),
    (err) => err instanceof ConnectorError && err.code === 'PRODIGI_REDIRECT_REJECTED'
  );

  const leakyErrClient = createProdigiClient({
    mode: 'test',
    apiKey: secretKey,
    fetchImpl: async () => {
      throw new Error(`connect failed using key ${secretKey}`);
    }
  });
  await assert.rejects(
    () => leakyErrClient.listOrders({ top: 1 }),
    (err) =>
      err instanceof ConnectorError &&
      err.code === 'PRODIGI_TRANSPORT_ERROR' &&
      !err.message.includes(secretKey) &&
      err.message.includes('[REDACTED]')
  );

  assert.equal(redactSecret(`boom ${secretKey}`, secretKey), 'boom [REDACTED]');
});

test('resolveProdigiBaseUrl enforces loopback-only http, rejects query/hash, and blocks cross-pinning', () => {
  assert.equal(resolveProdigiBaseUrl('test', 'http://127.0.0.1:9999/v4.0/'), 'http://127.0.0.1:9999/v4.0');
  assert.equal(resolveProdigiBaseUrl('test', 'http://localhost:9999/v4.0'), 'http://localhost:9999/v4.0');
  assert.equal(resolveProdigiBaseUrl('test', 'http://[::1]:9999/v4.0'), 'http://[::1]:9999/v4.0');

  assert.throws(
    () => resolveProdigiBaseUrl('test', 'http://mock.internal:9999/v4.0'),
    (err) => err instanceof ConfigurationError && /loopback/.test(err.message)
  );
  assert.throws(
    () => resolveProdigiBaseUrl('test', 'https://mock.example/v4.0?foo=1'),
    (err) => err instanceof ConfigurationError && /query/.test(err.message)
  );
  assert.throws(
    () => resolveProdigiBaseUrl('test', 'https://mock.example/v4.0#frag'),
    (err) => err instanceof ConfigurationError && /query|fragment/.test(err.message)
  );
  assert.throws(
    () => resolveProdigiBaseUrl('test', 'https://api.prodigi.com/v4.0'),
    (err) => err instanceof ConfigurationError && /cross-pin/.test(err.message)
  );
  assert.throws(
    () => resolveProdigiBaseUrl('live', 'https://api.sandbox.prodigi.com/v4.0'),
    (err) => err instanceof ConfigurationError && /cross-pin/.test(err.message)
  );
});

test('createProdigiClient cancels 3xx response body and redacts key before slicing', async () => {
  const secretKey = 'SECRET-PRODIGI-KEY-98765';
  let cancelled = false;

  const redirectClient = createProdigiClient({
    mode: 'live',
    apiKey: secretKey,
    fetchImpl: async () => ({
      status: 302,
      body: { cancel: async () => { cancelled = true; } }
    })
  });
  await assert.rejects(
    () => redirectClient.listOrders({ top: 1 }),
    (err) => err instanceof ConnectorError && err.code === 'PRODIGI_REDIRECT_REJECTED'
  );
  assert.equal(cancelled, true);

  const longErrorText = `${'a'.repeat(495)}${secretKey}tail`;
  const redactClient = createProdigiClient({
    mode: 'test',
    apiKey: secretKey,
    fetchImpl: async () => new Response(longErrorText, { status: 500 })
  });
  const res = await redactClient.listOrders({ top: 1 });
  assert.equal(res.text.includes('SECRET-PRODIGI'), false);
  assert.ok(res.text.length <= 500);
});

test('createProdigiClient enforces bounded timeout across headers and body read', async () => {
  // Production client timers call .unref(), so keep the event loop alive while fake fetch waits on signal.
  const keepAlive = setInterval(() => {}, 50);
  try {
    const client = createProdigiClient({
      mode: 'test',
      apiKey: 'test-key',
      timeoutMs: 250,
      fetchImpl: async (_url, opts) => new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
      })
    });
    await assert.rejects(
      () => client.listOrders({ top: 1 }),
      (err) => err instanceof ConnectorError && err.code === 'PRODIGI_TIMEOUT' && err.statusCode === 504
    );

    // Body read stalls after headers arrive.
    const bodyTimeoutClient = createProdigiClient({
      mode: 'test',
      apiKey: 'test-key',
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
      () => bodyTimeoutClient.listOrders({ top: 1 }),
      (err) => err instanceof ConnectorError && err.code === 'PRODIGI_TIMEOUT' && err.statusCode === 504
    );
  } finally {
    clearInterval(keepAlive);
  }
});
