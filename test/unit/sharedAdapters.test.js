'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateOverrideUrl,
  redactSecret,
  createJsonHttpClient
} = require('../../src/adapters/shared/httpClient');
const {
  getCurrencyMinorDigits,
  majorToMinorUnits,
  normalizeIdempotencyKey,
  normalizeIsoTimestamp,
  sanitizeTrackingUrl
} = require('../../src/adapters/shared/mapping');
const { ConfigurationError, ConnectorError } = require('../../src/contract/errors');

test('shared httpClient validateOverrideUrl enforces loopback, no creds/query/fragment, and cross-pin hook', () => {
  assert.equal(validateOverrideUrl('http://127.0.0.1:8080/api/'), 'http://127.0.0.1:8080/api');
  assert.equal(validateOverrideUrl('https://mock.example/api'), 'https://mock.example/api');
  assert.throws(() => validateOverrideUrl('ftp://mock.example/api'), ConfigurationError);
  assert.throws(() => validateOverrideUrl('https://user:pass@mock.example/api'), /credentials/);
  assert.throws(() => validateOverrideUrl('https://mock.example/api?a=1'), /query/);
  assert.throws(() => validateOverrideUrl('https://mock.example/api#frag'), /fragment/);
  assert.throws(() => validateOverrideUrl('http://remote.example/api'), /loopback/);
  assert.throws(
    () => validateOverrideUrl('https://prod.example/api', {
      mode: 'test',
      label: 'Demo',
      checkCrossPin: (_parsed, hostname, mode, label) => {
        if (mode === 'test' && hostname === 'prod.example') {
          throw new ConfigurationError(`${label} cross-pin blocked`);
        }
      }
    }),
    /cross-pin blocked/
  );
});

test('shared httpClient createJsonHttpClient normalizes baseUrl, redacts secrets, cancels 3xx, and handles transport/JSON errors', async () => {
  const secret = 'tok_SHARED-SECRET-VALUE-123';
  let capturedUrl = null;
  const client = createJsonHttpClient({
    providerLabel: 'Demo',
    errorPrefix: 'DEMO',
    baseUrl: 'https://demo.example/v1///',
    defaultHeaders: { authorization: `Bearer ${secret}` },
    secretToRedact: secret,
    fetchImpl: async (url, opts) => {
      capturedUrl = url;
      assert.equal(opts.redirect, 'manual');
      assert.equal(opts.headers.authorization, `Bearer ${secret}`);
      return new Response(`${'x'.repeat(495)}${secret}tail`, { status: 502 });
    }
  });
  const res = await client.request('GET', '/ping');
  assert.equal(capturedUrl, 'https://demo.example/v1/ping');
  assert.equal(res.ok, false);
  assert.equal(res.text.includes(secret), false);
  assert.ok(res.text.length <= 500);
  assert.equal(redactSecret(`err\n${secret}`, secret), 'err [REDACTED]');

  let cancelled = false;
  const redirectClient = createJsonHttpClient({
    providerLabel: 'Demo',
    errorPrefix: 'DEMO',
    baseUrl: 'https://demo.example/v1',
    fetchImpl: async () => ({ status: 307, body: { cancel: async () => { cancelled = true; } } })
  });
  await assert.rejects(
    () => redirectClient.request('GET', '/redirect'),
    (err) => err instanceof ConnectorError && err.code === 'DEMO_REDIRECT_REJECTED'
  );
  assert.equal(cancelled, true);

  const transportErrClient = createJsonHttpClient({
    providerLabel: 'Demo',
    errorPrefix: 'DEMO',
    baseUrl: 'https://demo.example/v1',
    secretToRedact: secret,
    fetchImpl: async () => {
      throw new Error(`socket failed with ${secret}`);
    }
  });
  await assert.rejects(
    () => transportErrClient.request('GET', '/fail'),
    (err) => (
      err instanceof ConnectorError &&
      err.code === 'DEMO_TRANSPORT_ERROR' &&
      err.statusCode === 502 &&
      !err.message.includes(secret) &&
      err.message.includes('[REDACTED]')
    )
  );

  const badJsonClient = createJsonHttpClient({
    providerLabel: 'Demo',
    errorPrefix: 'DEMO',
    baseUrl: 'https://demo.example/v1',
    fetchImpl: async () => new Response('{not json', { status: 200 })
  });
  await assert.rejects(
    () => badJsonClient.request('GET', '/bad-json'),
    (err) => err instanceof ConnectorError && err.code === 'DEMO_INVALID_RESPONSE' && err.statusCode === 502
  );
});

test('shared httpClient enforces streaming byte cap and timeout across headers and body read', async () => {
  let streamCancelled = false;
  const oversizedClient = createJsonHttpClient({
    providerLabel: 'Demo',
    errorPrefix: 'DEMO',
    baseUrl: 'https://demo.example/v1',
    maxResponseBytes: 1024,
    fetchImpl: async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(700));
          controller.enqueue(new Uint8Array(700));
        },
        cancel() {
          streamCancelled = true;
        }
      });
      return new Response(body, { status: 200 });
    }
  });
  await assert.rejects(
    () => oversizedClient.request('GET', '/big'),
    (err) => err instanceof ConnectorError && err.code === 'DEMO_RESPONSE_TOO_LARGE' && err.statusCode === 502
  );
  assert.equal(streamCancelled, true);

  const keepAlive = setInterval(() => {}, 50);
  try {
    const headerTimeoutClient = createJsonHttpClient({
      providerLabel: 'Demo',
      errorPrefix: 'DEMO',
      baseUrl: 'https://demo.example/v1',
      timeoutMs: 250,
      fetchImpl: async (_url, opts) => new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
      })
    });
    await assert.rejects(
      () => headerTimeoutClient.request('GET', '/slow-headers'),
      (err) => err instanceof ConnectorError && err.code === 'DEMO_TIMEOUT' && err.statusCode === 504
    );

    const bodyTimeoutClient = createJsonHttpClient({
      providerLabel: 'Demo',
      errorPrefix: 'DEMO',
      baseUrl: 'https://demo.example/v1',
      timeoutMs: 250,
      fetchImpl: async (_url, opts) => {
        const body = new ReadableStream({
          start(controller) {
            opts.signal.addEventListener('abort', () => controller.error(opts.signal.reason));
          }
        });
        return new Response(body, { status: 200 });
      }
    });
    await assert.rejects(
      () => bodyTimeoutClient.request('GET', '/slow-body'),
      (err) => err instanceof ConnectorError && err.code === 'DEMO_TIMEOUT' && err.statusCode === 504
    );
  } finally {
    clearInterval(keepAlive);
  }
});

test('shared mapping helpers cover money math, idempotency prefix hashing, timestamps, and tracking URLs', () => {
  assert.equal(getCurrencyMinorDigits('JPY'), 0);
  assert.equal(getCurrencyMinorDigits('USD'), 2);
  assert.equal(getCurrencyMinorDigits('KWD'), 3);
  assert.equal(majorToMinorUnits('12.345', 'USD'), 1235);
  assert.equal(majorToMinorUnits('100.5', 'JPY'), 101);
  assert.equal(majorToMinorUnits('1.2345', 'KWD'), 1235);
  assert.throws(
    () => majorToMinorUnits('-1.00', 'USD', { providerLabel: 'Demo', errorCode: 'DEMO_BAD' }),
    (err) => err instanceof ConnectorError && err.code === 'DEMO_BAD'
  );
  assert.throws(
    () => majorToMinorUnits('999999999999999.99', 'USD', { providerLabel: 'Demo', errorCode: 'DEMO_OVERFLOW' }),
    (err) => err instanceof ConnectorError && err.code === 'DEMO_OVERFLOW'
  );

  assert.equal(normalizeIdempotencyKey('abcdefghijklmnop', { prefix: 'dm-', maxLength: 100 }), 'abcdefghijklmnop');
  assert.match(normalizeIdempotencyKey('dm-literal-key-1234', { prefix: 'dm-', maxLength: 100 }), /^dm-[0-9a-f]{64}$/);
  assert.match(normalizeIdempotencyKey('k'.repeat(101), { prefix: 'dm-', maxLength: 100 }), /^dm-[0-9a-f]{64}$/);
  assert.throws(() => normalizeIdempotencyKey('abcdefghijklmnop', {}), ConfigurationError);
  assert.throws(() => normalizeIdempotencyKey('abcdefghijklmnop', { prefix: '' }), ConfigurationError);

  assert.equal(normalizeIsoTimestamp('2026-12-23T12:00:00+00:00', 'fallback'), '2026-12-23T12:00:00.000Z');
  assert.equal(normalizeIsoTimestamp('not-a-date', 'fallback'), 'fallback');

  assert.equal(sanitizeTrackingUrl('https://track.example/123'), 'https://track.example/123');
  assert.equal(sanitizeTrackingUrl('http://track.example/123'), undefined);
  assert.equal(sanitizeTrackingUrl('https://user:pass@track.example/123'), undefined);
  assert.equal(sanitizeTrackingUrl(`https://track.example/${'a'.repeat(500)}`), undefined);
  assert.equal(sanitizeTrackingUrl('https://track.example/abc\n123'), undefined);
});
