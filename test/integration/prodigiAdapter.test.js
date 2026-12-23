'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createAppServer, runStartupProbe } = require('../../src/server');
const { createProdigiAdapter } = require('../../src/adapters/prodigi');
const { createAdapterRegistry } = require('../../src/adapters/registry');
const { whccAdapter } = require('../../src/adapters/whcc');
const { signConnectorPayload } = require('../../src/contract/hmac');
const { ModeMismatchError, UnauthorizedError } = require('../../src/contract/errors');
const {
  CONTRACT_VERSION,
  SIGNATURE_HEADER,
  IDEMPOTENCY_HEADER,
  validateCapabilitiesResponse,
  validateQuoteResponse,
  validateSubmissionResponse,
  validateSubmissionStatusResponse,
  validateCancelResponse,
  validateErrorResponse
} = require('../../src/contract/schema');
const { createMockProdigiServer } = require('../mocks/mockProdigiServer');

const OUTBOUND_SECRET = 'outbound-secret-0123456789abcdef';
const WEBHOOK_SECRET = 'webhook-secret-fedcba9876543210';
const SANDBOX_KEY = 'sandbox-api-key-alpha';
const LIVE_KEY = 'live-api-key-omega';

function sendRequest(baseUrl, method, pathname, { body = null, headers = {}, secret = OUTBOUND_SECRET } = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (body !== null) {
      reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = Buffer.byteLength(rawBody);
    }
    if (secret) {
      reqHeaders[SIGNATURE_HEADER] = signConnectorPayload(rawBody, secret);
    }
    const parsed = new URL(pathname, baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            json: text ? JSON.parse(text) : null
          });
        });
      }
    );
    req.on('error', reject);
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

function makeQuoteReq(overrides = {}) {
  return {
    contractVersion: CONTRACT_VERSION,
    mode: 'test',
    currencyHint: 'EUR',
    recipient: {
      name: 'Studio Recipient',
      line1: '10 Abbey Street',
      city: 'Dublin',
      postalCode: 'D01 F5P2',
      country: 'IE'
    },
    shippingServiceCode: 'Standard',
    items: [
      {
        orderItemIndex: 0,
        externalProductCode: 'GLOBAL-PAP-4X6',
        externalOptions: { finish: 'lustre' },
        quantity: 2
      }
    ],
    ...overrides
  };
}

function makeSubmissionReq(overrides = {}) {
  return {
    contractVersion: CONTRACT_VERSION,
    submissionId: crypto.randomUUID(),
    orderId: crypto.randomUUID(),
    mode: 'test',
    snapshotHash: 'a'.repeat(64),
    artworkVersion: 'b'.repeat(64),
    recipient: {
      name: 'Studio Recipient',
      line1: '10 Abbey Street',
      city: 'Dublin',
      postalCode: 'D01 F5P2',
      country: 'IE',
      email: 'buyer@example.test'
    },
    shippingServiceCode: 'Standard',
    items: [
      {
        orderItemIndex: 0,
        quantity: 1,
        externalProductCode: 'GLOBAL-PAP-4X6',
        externalOptions: { finish: 'lustre' },
        artwork: {
          url: 'https://studio.example/api/print-sales/artwork/tok-1',
          expiresAt: '2026-12-24T12:00:00.000Z',
          sha256: 'c'.repeat(64),
          sizeBytes: 2048,
          mimeType: 'image/jpeg',
          widthPx: 1200,
          heightPx: 1800,
          widthMm: 102,
          heightMm: 152,
          dpi: 300,
          colourSpace: 'srgb'
        }
      }
    ],
    ...overrides
  };
}

async function withStack({ mode = 'test', apiKey = SANDBOX_KEY, scenario = 'clean', maxBodyBytes = undefined } = {}, fn) {
  const mockProdigi = createMockProdigiServer({
    environment: mode === 'live' ? 'live' : 'sandbox',
    apiKey: mode === 'live' ? LIVE_KEY : SANDBOX_KEY,
    scenario
  });
  const prodigi = await mockProdigi.start();
  const prodigiAdapter = createProdigiAdapter();
  const server = createAppServer({
    maxBodyBytes,
    env: {
      LAB_PROVIDER: 'prodigi',
      LAB_MODE: mode,
      PRODIGI_API_KEY: apiKey,
      OUTBOUND_SECRET,
      WEBHOOK_SECRET,
      ARTWORK_MODE: 'direct',
      API_BASE_URL_OVERRIDE: prodigi.baseUrl
    },
    adapterRegistry: createAdapterRegistry({ prodigi: prodigiAdapter, whcc: whccAdapter })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ baseUrl, mockProdigi, prodigiUrl: prodigi.baseUrl });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await prodigi.close();
  }
}

test('full v1 lifecycle against mockProdigiServer (capabilities, quotes, submit, status, cancel)', async () => {
  await withStack({}, async ({ baseUrl, mockProdigi }) => {
    // 1. Capabilities
    const caps = await sendRequest(baseUrl, 'GET', '/v1/capabilities');
    assert.equal(caps.statusCode, 200);
    const validCaps = validateCapabilitiesResponse(caps.json);
    assert.equal(validCaps.providerLabel, 'Prodigi');
    assert.equal(validCaps.mode, 'test');
    assert.equal(validCaps.capabilities.requireSignedArtworkFetch, false);

    // 2. Quote (exact minor units)
    const quote = await sendRequest(baseUrl, 'POST', '/v1/quotes', { body: makeQuoteReq() });
    assert.equal(quote.statusCode, 200);
    const validQuote = validateQuoteResponse(quote.json);
    assert.equal(validQuote.itemsTotalMinor, 900); // 2 * 4.50
    assert.equal(validQuote.shippingMinor, 425);
    assert.equal(validQuote.taxMinor, 305); // 23% of 13.25 = 3.0475 -> 3.05
    assert.equal(validQuote.totalMinor, 1630);
    assert.equal(validQuote.isEstimate, false);

    // 3. Quote error mapping (unknown SKU & invalid country)
    const badSku = await sendRequest(baseUrl, 'POST', '/v1/quotes', {
      body: makeQuoteReq({
        items: [{ orderItemIndex: 0, externalProductCode: 'NO-SUCH-SKU', externalOptions: {}, quantity: 1 }]
      })
    });
    assert.equal(badSku.statusCode, 422);
    assert.equal(validateErrorResponse(badSku.json).code, 'UNKNOWN_SKU');

    const badCountry = await sendRequest(baseUrl, 'POST', '/v1/quotes', {
      body: makeQuoteReq({
        recipient: { name: 'Ada', line1: '1 St', city: 'Nowhere', postalCode: '000', country: 'ZZ' }
      })
    });
    assert.equal(badCountry.statusCode, 422);
    assert.equal(validateErrorResponse(badCountry.json).code, 'INVALID_ADDRESS');

    // 4. Quote with omitted tax sets isEstimate: true
    mockProdigi.setScenario('omit_tax');
    const estQuote = await sendRequest(baseUrl, 'POST', '/v1/quotes', { body: makeQuoteReq() });
    assert.equal(estQuote.statusCode, 200);
    assert.equal(validateQuoteResponse(estQuote.json).isEstimate, true);
    mockProdigi.setScenario('clean');

    // 5. Submit (201 accepted) + replay (200)
    const subReq = makeSubmissionReq();
    const idemKey = 'idem-prodigi-lifecycle-001';
    const sub = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: idemKey },
      body: subReq
    });
    assert.equal(sub.statusCode, 201);
    const validSub = validateSubmissionResponse(sub.json);
    assert.equal(validSub.status, 'accepted');
    assert.equal(validSub.externalOrders.length, 1);

    const replay = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: idemKey },
      body: subReq
    });
    assert.equal(replay.statusCode, 200);
    assert.deepEqual(replay.json, validSub);

    // 6. Poll status (200) & missing submission (404)
    const status = await sendRequest(baseUrl, 'GET', `/v1/submissions/${subReq.submissionId}`);
    assert.equal(status.statusCode, 200);
    const validStatus = validateSubmissionStatusResponse(status.json);
    assert.equal(validStatus.status, 'accepted');

    const missing = await sendRequest(baseUrl, 'GET', `/v1/submissions/${crypto.randomUUID()}`);
    assert.equal(missing.statusCode, 404);
    assert.equal(validateErrorResponse(missing.json).code, 'NOT_FOUND');

    // 7. Cancel (200 cancelled)
    const cancel = await sendRequest(baseUrl, 'POST', `/v1/submissions/${subReq.submissionId}/cancel`, {
      body: { contractVersion: CONTRACT_VERSION, mode: 'test', reason: 'Customer request' }
    });
    assert.equal(cancel.statusCode, 200);
    const validCancel = validateCancelResponse(cancel.json);
    assert.equal(validCancel.status, 'cancelled');
    assert.deepEqual(validCancel.affectedExternalOrders, [validSub.providerSubmissionRef]);
  });
});

test('queued (202), rejected (422) replay caching, and server error redaction', async () => {
  await withStack({ scenario: 'awaiting_assets' }, async ({ baseUrl, mockProdigi }) => {
    const queuedReq = makeSubmissionReq();
    const queuedKey = 'idem-prodigi-queued-0001';
    const queued = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: queuedKey },
      body: queuedReq
    });
    assert.equal(queued.statusCode, 202);
    assert.equal(validateSubmissionResponse(queued.json).status, 'queued');

    const queuedReplay = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: queuedKey },
      body: queuedReq
    });
    assert.equal(queuedReplay.statusCode, 200);
    assert.deepEqual(queuedReplay.json, queued.json);

    // Deterministic validation rejection returns 422 SubmissionResponse and replays as 422.
    mockProdigi.setScenario('validation_failed');
    const rejReq = makeSubmissionReq();
    const rejKey = 'idem-prodigi-rejected-01';
    const rejected = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: rejKey },
      body: rejReq
    });
    assert.equal(rejected.statusCode, 422);
    assert.equal(validateSubmissionResponse(rejected.json).status, 'rejected');

    const rejReplay = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: rejKey },
      body: rejReq
    });
    assert.equal(rejReplay.statusCode, 422);
    assert.deepEqual(rejReplay.json, rejected.json);

    // Upstream 500 echoing API key returns 502 with [REDACTED].
    mockProdigi.setScenario('server_error');
    const errRes = await sendRequest(baseUrl, 'POST', '/v1/quotes', { body: makeQuoteReq() });
    assert.equal(errRes.statusCode, 502);
    assert.equal(JSON.stringify(errRes.json).includes(SANDBOX_KEY), false);
    assert.equal(errRes.json.message.includes('[REDACTED]'), true);
  });
});

test('multi-shipment tracking, insecure trackingUrl omission, and cancel refused/pending', async () => {
  await withStack({ scenario: 'multi_shipment' }, async ({ baseUrl, mockProdigi }) => {
    const multiReq = makeSubmissionReq({
      items: [
        makeSubmissionReq().items[0],
        { ...makeSubmissionReq().items[0], orderItemIndex: 1 }
      ]
    });
    const created = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-prodigi-multi-0001' },
      body: multiReq
    });
    assert.equal(created.statusCode, 201);

    const status = await sendRequest(baseUrl, 'GET', `/v1/submissions/${multiReq.submissionId}`);
    assert.equal(status.statusCode, 200);
    const valid = validateSubmissionStatusResponse(status.json);
    assert.equal(valid.status, 'partially_dispatched');
    assert.equal(valid.shipments[0].trackingUrl, 'https://tracking.example/DHL-TRACK-001');

    // Insecure http:// tracking URL omitted without failing validation.
    mockProdigi.setScenario('insecure_tracking_url');
    const insecureReq = makeSubmissionReq();
    await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-prodigi-insec-0001' },
      body: insecureReq
    });
    const insecureStatus = await sendRequest(baseUrl, 'GET', `/v1/submissions/${insecureReq.submissionId}`);
    assert.equal(insecureStatus.statusCode, 200);
    assert.equal(validateSubmissionStatusResponse(insecureStatus.json).shipments[0].trackingUrl, undefined);

    // Already shipped order refuses cancellation.
    mockProdigi.setScenario('already_shipped');
    const shippedReq = makeSubmissionReq();
    await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-prodigi-shipped-01' },
      body: shippedReq
    });
    const refusedCancel = await sendRequest(baseUrl, 'POST', `/v1/submissions/${shippedReq.submissionId}/cancel`, {
      body: { contractVersion: CONTRACT_VERSION, mode: 'test' }
    });
    assert.equal(refusedCancel.statusCode, 200);
    assert.equal(validateCancelResponse(refusedCancel.json).status, 'refused');

    // Async pending cancel returns cancel_pending.
    mockProdigi.setScenario('cancel_pending');
    const pendReq = makeSubmissionReq();
    await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-prodigi-pending-01' },
      body: pendReq
    });
    const pendingCancel = await sendRequest(baseUrl, 'POST', `/v1/submissions/${pendReq.submissionId}/cancel`, {
      body: { contractVersion: CONTRACT_VERSION, mode: 'test' }
    });
    assert.equal(pendingCancel.statusCode, 200);
    assert.equal(validateCancelResponse(pendingCancel.json).status, 'cancel_pending');
  });
});

test('verifyModeAndAuth detects opposite-environment key mismatch and invalid keys', async () => {
  const sandboxMock = createMockProdigiServer({ environment: 'sandbox', apiKey: SANDBOX_KEY });
  const liveMock = createMockProdigiServer({ environment: 'live', apiKey: LIVE_KEY });
  const sandbox = await sandboxMock.start();
  const live = await liveMock.start();

  try {
    const adapter = createProdigiAdapter({ oppositeBaseUrlOverride: live.baseUrl });

    // Valid sandbox key under test mode succeeds.
    const ok = await adapter.verifyModeAndAuth({
      mode: 'test',
      apiKey: SANDBOX_KEY,
      apiBaseUrlOverride: sandbox.baseUrl
    });
    assert.equal(ok.ok, true);

    // Live key under LAB_MODE=test aborts with MODE_MISMATCH without leaking key.
    await assert.rejects(
      () => adapter.verifyModeAndAuth({
        mode: 'test',
        apiKey: LIVE_KEY,
        apiBaseUrlOverride: sandbox.baseUrl
      }),
      (err) =>
        err instanceof ModeMismatchError &&
        err.code === 'MODE_MISMATCH' &&
        /FATAL: LAB_MODE=test/.test(err.message) &&
        /LIVE/.test(err.message) &&
        !err.message.includes(LIVE_KEY)
    );

    // Bogus key rejected by both environments raises INVALID_API_KEY.
    await assert.rejects(
      () => adapter.verifyModeAndAuth({
        mode: 'test',
        apiKey: 'completely-invalid-key',
        apiBaseUrlOverride: sandbox.baseUrl
      }),
      (err) =>
        err instanceof UnauthorizedError &&
        err.code === 'INVALID_API_KEY' &&
        !err.message.includes('completely-invalid-key')
    );

    // SKIP_STARTUP_PROBE=true bypasses probe cleanly.
    const skipped = await runStartupProbe(
      { provider: 'prodigi', mode: 'test', apiKey: 'unused' },
      createAdapterRegistry({ prodigi: adapter, whcc: whccAdapter }),
      { SKIP_STARTUP_PROBE: 'true' }
    );
    assert.deepEqual(skipped, { skipped: true });
  } finally {
    await sandbox.close();
    await live.close();
  }
});

test('M1 hardening checks: 413 sets connection: close and malformed URL returns 400', async () => {
  await withStack({ maxBodyBytes: 64 }, async ({ baseUrl }) => {
    const oversized = await sendRequest(baseUrl, 'POST', '/v1/quotes', {
      body: JSON.stringify({ pad: 'x'.repeat(200) })
    });
    assert.equal(oversized.statusCode, 413);
    assert.equal(oversized.headers.connection, 'close');
    assert.equal(validateErrorResponse(oversized.json).code, 'PAYLOAD_TOO_LARGE');

    const parsedBase = new URL(baseUrl);
    const malformed = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsedBase.hostname,
          port: parsedBase.port,
          path: 'http://[::invalid',
          method: 'GET'
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode,
              json: JSON.parse(Buffer.concat(chunks).toString('utf8'))
            });
          });
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(validateErrorResponse(malformed.json).code, 'VALIDATION_ERROR');
  });
});

test('getSubmission returns null (404) when Prodigi returns a non-matching merchantReference', async () => {
  const wrongRefAdapter = createProdigiAdapter({
    fetchImpl: async () => new Response(
      JSON.stringify({
        outcome: 'Ok',
        orders: [{ id: 'ord_wrong', merchantReference: crypto.randomUUID(), items: [] }]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  });
  const result = await wrongRefAdapter.getSubmission(
    { mode: 'test', apiKey: SANDBOX_KEY, apiBaseUrlOverride: 'http://127.0.0.1:9999/v4.0' },
    crypto.randomUUID()
  );
  assert.equal(result, null);
});
