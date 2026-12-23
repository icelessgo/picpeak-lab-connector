'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createAppServer } = require('../../src/server');
const { createWhccAdapter, listWhccSubmissionStatuses } = require('../../src/adapters/whcc');
const { createAdapterRegistry } = require('../../src/adapters/registry');
const { prodigiAdapter } = require('../../src/adapters/prodigi');
const { createWebhookRelay } = require('../../src/core/webhookRelay');
const { signConnectorPayload, verifyConnectorSignature } = require('../../src/contract/hmac');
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
  validateWebhookEvent,
  validateErrorResponse
} = require('../../src/contract/schema');
const { createMockWhccServer } = require('../mocks/mockWhccServer');

const OUTBOUND_SECRET = 'outbound-secret-0123456789abcdef';
const WEBHOOK_SECRET = 'webhook-secret-fedcba9876543210';
const SANDBOX_TOKEN = 'sk_test_whcc_alpha';
const LIVE_TOKEN = 'sk_live_whcc_omega';
const LAB_WEBHOOK_TOKEN = 'whcc_wh_token_0123456789abcdef';
const CONNECTION_ID = '22222222-2222-4222-8222-222222222222';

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
    currencyHint: 'USD',
    recipient: {
      name: 'Studio Buyer',
      line1: '2840 Lone Oak Parkway',
      city: 'Eagan',
      region: 'MN',
      postalCode: '55121',
      country: 'US',
      phone: '6515551234',
      email: 'buyer@example.test'
    },
    shippingServiceCode: 'dropship_lowest_cost',
    items: [
      {
        orderItemIndex: 0,
        externalProductCode: 'photo-print',
        externalOptions: { size: '4x6', printing_material: 'paper', surface: 'lustre' },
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
      name: 'Studio Buyer',
      line1: '2840 Lone Oak Parkway',
      city: 'Eagan',
      region: 'MN',
      postalCode: '55121',
      country: 'US',
      phone: '6515551234',
      email: 'buyer@example.test'
    },
    shippingServiceCode: 'dropship_lowest_cost',
    items: [
      {
        orderItemIndex: 0,
        quantity: 1,
        externalProductCode: 'photo-print',
        externalOptions: { size: '4x6', printing_material: 'paper', surface: 'lustre' },
        artwork: {
          url: 'https://studio.example/api/print-sales/artwork/tok-whcc-1',
          expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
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

test('WHCC 2026-10 full v1 lifecycle, multi-order fanout, cancel-actions token, and zero-trust webhook relay', async () => {
  const mockWhcc = createMockWhccServer({ environment: 'sandbox', apiKey: SANDBOX_TOKEN });
  const whcc = await mockWhcc.start();

  const receivedWebhooks = [];
  const sink = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      assert.equal(
        verifyConnectorSignature({ rawBody, signatureHeader: req.headers[SIGNATURE_HEADER], secret: WEBHOOK_SECRET }).valid,
        true
      );
      receivedWebhooks.push(validateWebhookEvent(JSON.parse(rawBody.toString('utf8'))));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => sink.listen(0, '127.0.0.1', resolve));
  const sinkUrl = `http://127.0.0.1:${sink.address().port}/api/print-sales/connectors/${CONNECTION_ID}/events`;

  const server = createAppServer({
    webhookRelay: createWebhookRelay({ maxAttempts: 2, baseDelayMs: 5 }),
    env: {
      LAB_PROVIDER: 'whcc',
      LAB_MODE: 'test',
      WHCC_API_KEY: SANDBOX_TOKEN,
      OUTBOUND_SECRET,
      WEBHOOK_SECRET,
      ARTWORK_MODE: 'direct',
      PICPEAK_CONNECTION_ID: CONNECTION_ID,
      PICPEAK_WEBHOOK_URL: sinkUrl,
      LAB_WEBHOOK_TOKEN,
      API_BASE_URL_OVERRIDE: whcc.baseUrl
    },
    adapterRegistry: createAdapterRegistry({ prodigi: prodigiAdapter, whcc: createWhccAdapter() })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Capabilities
    const caps = await sendRequest(baseUrl, 'GET', '/v1/capabilities');
    assert.equal(caps.statusCode, 200);
    assert.equal(validateCapabilitiesResponse(caps.json).providerLabel, 'WHCC');

    // 2. 2-step Quote (configured-products -> submissions/calculate)
    const quote = await sendRequest(baseUrl, 'POST', '/v1/quotes', { body: makeQuoteReq() });
    assert.equal(quote.statusCode, 200);
    const validQuote = validateQuoteResponse(quote.json);
    assert.equal(validQuote.itemsTotalMinor, 250); // 2 * 1.25
    assert.equal(validQuote.shippingMinor, 995);
    assert.equal(validQuote.taxMinor, 101); // 8.125% of 12.45 = 1.01156 -> 1.01
    assert.equal(validQuote.totalMinor, 1346);
    assert.equal(validQuote.taxIncluded, true);
    assert.equal(validQuote.isEstimate, false);

    // Error mapping
    const badSku = await sendRequest(baseUrl, 'POST', '/v1/quotes', {
      body: makeQuoteReq({ items: [{ orderItemIndex: 0, externalProductCode: 'no-such-product', externalOptions: {}, quantity: 1 }] })
    });
    assert.equal(badSku.statusCode, 422);
    assert.equal(validateErrorResponse(badSku.json).code, 'UNKNOWN_SKU');

    const badCountry = await sendRequest(baseUrl, 'POST', '/v1/quotes', {
      body: makeQuoteReq({ recipient: { name: 'Ada', line1: '1 St', city: 'X', postalCode: '000', country: 'ZZ' } })
    });
    assert.equal(badCountry.statusCode, 422);
    assert.equal(validateErrorResponse(badCountry.json).code, 'INVALID_ADDRESS');

    // Omitted tax sets isEstimate: true
    mockWhcc.setScenario('omit_tax');
    const estQuote = await sendRequest(baseUrl, 'POST', '/v1/quotes', { body: makeQuoteReq() });
    assert.equal(validateQuoteResponse(estQuote.json).isEstimate, true);
    mockWhcc.setScenario('clean');

    // 3. Submit (201 accepted) + idempotent replay (200) + poll (200) + missing (404)
    const subReq = makeSubmissionReq();
    const idemKey = 'idem-whcc-2026-lifecycle-01';
    const sub = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: idemKey },
      body: subReq
    });
    assert.equal(sub.statusCode, 201);
    const validSub = validateSubmissionResponse(sub.json);
    assert.equal(validSub.status, 'accepted');

    const replay = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: idemKey },
      body: subReq
    });
    assert.equal(replay.statusCode, 200);
    assert.deepEqual(replay.json, validSub);

    const status = await sendRequest(baseUrl, 'GET', `/v1/submissions/${subReq.submissionId}`);
    assert.equal(status.statusCode, 200);
    assert.equal(validateSubmissionStatusResponse(status.json).status, 'accepted');

    const missing = await sendRequest(baseUrl, 'GET', `/v1/submissions/${crypto.randomUUID()}`);
    assert.equal(missing.statusCode, 404);

    // 4. Zero-trust inbound webhook ignores forged status in body
    const badToken = await sendRequest(baseUrl, 'POST', '/webhooks/whcc/wrong_token_0123456789', {
      body: { submissionId: validSub.providerSubmissionRef },
      secret: null
    });
    assert.equal(badToken.statusCode, 401);

    const whRes = await sendRequest(baseUrl, 'POST', `/webhooks/whcc/${LAB_WEBHOOK_TOKEN}`, {
      body: { id: 'whcc-evt-1', submissionId: validSub.providerSubmissionRef, status: 'shipped' },
      secret: null
    });
    assert.equal(whRes.statusCode, 200);
    assert.equal(receivedWebhooks.length, 1);
    assert.equal(receivedWebhooks[0].type, 'submission.accepted');

    // 5. Two-step Cancel (cancel-actions -> cancellation)
    const cancel = await sendRequest(baseUrl, 'POST', `/v1/submissions/${subReq.submissionId}/cancel`, {
      body: { contractVersion: CONTRACT_VERSION, mode: 'test', reason: 'Customer cancel' }
    });
    assert.equal(cancel.statusCode, 200);
    assert.equal(validateCancelResponse(cancel.json).status, 'cancelled');

    // 6. Queued (202), validation_failed (422), multi_order partial dispatch, insecure trackingUrl, cancel refused/pending
    mockWhcc.setScenario('queued');
    const qSub = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-whcc-queued-0001' },
      body: makeSubmissionReq()
    });
    assert.equal(qSub.statusCode, 202);
    assert.equal(validateSubmissionResponse(qSub.json).status, 'queued');

    mockWhcc.setScenario('validation_failed');
    const rejSub = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-whcc-reject-0001' },
      body: makeSubmissionReq()
    });
    assert.equal(rejSub.statusCode, 422);
    assert.equal(validateSubmissionResponse(rejSub.json).status, 'rejected');

    mockWhcc.setScenario('multi_order');
    const multiReq = makeSubmissionReq();
    await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-whcc-multi-00001' },
      body: multiReq
    });
    const multiStatus = await sendRequest(baseUrl, 'GET', `/v1/submissions/${multiReq.submissionId}`);
    assert.equal(validateSubmissionStatusResponse(multiStatus.json).status, 'partially_dispatched');

    mockWhcc.setScenario('insecure_tracking_url');
    const insecReq = makeSubmissionReq();
    await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-whcc-insec-00001' },
      body: insecReq
    });
    const insecStatus = await sendRequest(baseUrl, 'GET', `/v1/submissions/${insecReq.submissionId}`);
    assert.equal(validateSubmissionStatusResponse(insecStatus.json).shipments[0].trackingUrl, undefined);

    mockWhcc.setScenario('already_shipped');
    const shippedReq = makeSubmissionReq();
    await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-whcc-shipped-001' },
      body: shippedReq
    });
    const shippedCancel = await sendRequest(baseUrl, 'POST', `/v1/submissions/${shippedReq.submissionId}/cancel`, {
      body: { contractVersion: CONTRACT_VERSION, mode: 'test' }
    });
    assert.equal(validateCancelResponse(shippedCancel.json).status, 'refused');

    mockWhcc.setScenario('cancel_pending');
    const pendReq = makeSubmissionReq();
    await sendRequest(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-whcc-pending-001' },
      body: pendReq
    });
    const pendCancel = await sendRequest(baseUrl, 'POST', `/v1/submissions/${pendReq.submissionId}/cancel`, {
      body: { contractVersion: CONTRACT_VERSION, mode: 'test' }
    });
    assert.equal(validateCancelResponse(pendCancel.json).status, 'cancel_pending');

    // 7. Upstream 500 redacts bearer token
    mockWhcc.setScenario('server_error');
    const errRes = await sendRequest(baseUrl, 'POST', '/v1/quotes', { body: makeQuoteReq() });
    assert.equal(errRes.statusCode, 502);
    assert.equal(JSON.stringify(errRes.json).includes(SANDBOX_TOKEN), false);
    assert.equal(errRes.json.message.includes('[REDACTED]'), true);

    // 8. Poller helper filters to UUID references
    mockWhcc.setScenario('clean');
    const polled = await listWhccSubmissionStatuses({
      mode: 'test',
      apiKey: SANDBOX_TOKEN,
      apiBaseUrlOverride: whcc.baseUrl
    });
    assert.ok(polled.length >= 1);
    for (const entry of polled) validateSubmissionStatusResponse(entry);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => sink.close(resolve));
    await whcc.close();
  }
});

test('WHCC verifyModeAndAuth detects opposite-environment token mismatch', async () => {
  const sandboxMock = createMockWhccServer({ environment: 'sandbox', apiKey: SANDBOX_TOKEN });
  const liveMock = createMockWhccServer({ environment: 'live', apiKey: LIVE_TOKEN });
  const sandbox = await sandboxMock.start();
  const live = await liveMock.start();

  try {
    const adapter = createWhccAdapter({ oppositeBaseUrlOverride: live.baseUrl });
    const ok = await adapter.verifyModeAndAuth({
      mode: 'test',
      apiKey: SANDBOX_TOKEN,
      apiBaseUrlOverride: sandbox.baseUrl
    });
    assert.equal(ok.ok, true);

    await assert.rejects(
      () => adapter.verifyModeAndAuth({
        mode: 'test',
        apiKey: LIVE_TOKEN,
        apiBaseUrlOverride: sandbox.baseUrl
      }),
      (err) =>
        err instanceof ModeMismatchError &&
        err.code === 'MODE_MISMATCH' &&
        /FATAL: LAB_MODE=test/.test(err.message) &&
        !err.message.includes(LIVE_TOKEN)
    );

    await assert.rejects(
      () => adapter.verifyModeAndAuth({
        mode: 'test',
        apiKey: 'sk_bogus_token',
        apiBaseUrlOverride: sandbox.baseUrl
      }),
      (err) =>
        err instanceof UnauthorizedError &&
        err.code === 'INVALID_API_KEY' &&
        !err.message.includes('sk_bogus_token')
    );
  } finally {
    await sandbox.close();
    await live.close();
  }
});
