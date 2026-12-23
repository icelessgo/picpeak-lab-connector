'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createAppServer } = require('../../src/server');
const { createNotImplementedAdapter } = require('../../src/adapters/base');
const { createAdapterRegistry } = require('../../src/adapters/registry');
const { whccAdapter } = require('../../src/adapters/whcc');
const { signConnectorPayload } = require('../../src/contract/hmac');
const {
  CONTRACT_VERSION,
  SIGNATURE_HEADER,
  IDEMPOTENCY_HEADER,
  validateErrorResponse
} = require('../../src/contract/schema');

const OUTBOUND_SECRET = 'outbound-secret-0123456789abcdef';
const WEBHOOK_SECRET = 'webhook-secret-fedcba9876543210';

function makeTenantEnv(overrides = {}) {
  return {
    LAB_PROVIDER: 'prodigi',
    LAB_MODE: 'test',
    OUTBOUND_SECRET,
    WEBHOOK_SECRET,
    ...overrides
  };
}

function makeQuoteRequest(overrides = {}) {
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

function makeSubmissionRequest(overrides = {}) {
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
      country: 'IE'
    },
    shippingServiceCode: 'Standard',
    items: [
      {
        orderItemIndex: 0,
        quantity: 1,
        externalProductCode: 'GLOBAL-PAP-4X6',
        externalOptions: { finish: 'lustre' },
        artwork: {
          url: 'https://studio.example/api/print-sales/artwork/tok-valid',
          expiresAt: '2026-12-24T12:00:00.000Z',
          sha256: 'c'.repeat(64),
          sizeBytes: 1024,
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

function createMockProdigiAdapter(overrides = {}) {
  const calls = { createSubmission: 0, getSubmission: 0, cancelSubmission: 0 };
  const adapter = {
    provider: 'prodigi',
    async verifyModeAndAuth() {
      return { ok: true };
    },
    async getCapabilities(tenant) {
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenant.mode,
        providerLabel: 'Mock Prodigi',
        connectorVersion: '0.1.0-test',
        capabilities: {
          quote: true,
          cancel: true,
          statusPoll: true,
          requireSignedArtworkFetch: tenant.artworkMode === 'proxy',
          maxArtworkBytes: 268435456,
          formats: ['jpeg', 'png'],
          colourSpaces: ['srgb'],
          addressFields: ['name', 'line1', 'city', 'postalCode', 'country']
        },
        webhookEvents: ['submission.accepted', 'order.updated', 'shipment.created']
      };
    },
    async createQuote(tenant) {
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenant.mode,
        quoteId: 'q-test-001',
        currency: 'EUR',
        itemsTotalMinor: 500,
        shippingMinor: 400,
        taxMinor: 180,
        totalMinor: 1080,
        taxIncluded: false,
        isEstimate: false,
        expiresAt: '2026-12-23T12:30:00.000Z',
        warnings: []
      };
    },
    async createSubmission(tenant, submissionReq) {
      calls.createSubmission += 1;
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenant.mode,
        submissionId: submissionReq.submissionId,
        status: 'accepted',
        providerSubmissionRef: 'ord-test-001',
        externalOrders: [
          {
            externalOrderId: 'ord-test-001',
            status: 'in_production',
            rawProviderStatus: 'InProgress',
            lineAllocations: [
              { orderItemIndex: 0, quantity: 1, status: 'in_production', rawStatus: 'InProgress' }
            ]
          }
        ]
      };
    },
    async getSubmission(tenant, submissionId) {
      calls.getSubmission += 1;
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenant.mode,
        submissionId,
        status: 'accepted',
        providerSubmissionRef: 'ord-test-001',
        externalOrders: [],
        shipments: [],
        updatedAt: '2026-12-23T12:05:00.000Z'
      };
    },
    async cancelSubmission(tenant, submissionId) {
      calls.cancelSubmission += 1;
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenant.mode,
        submissionId,
        status: 'cancelled',
        affectedExternalOrders: ['ord-test-001']
      };
    },
    async parseAndVerifyInboundWebhook() {
      return [];
    },
    ...overrides
  };
  return { adapter, calls };
}

async function withServer(options, fn) {
  const server = createAppServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function sendRequest(baseUrl, method, pathname, { body = null, headers = {}, secret = OUTBOUND_SECRET, signAt = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (body !== null) {
      reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = Buffer.byteLength(rawBody);
    }
    if (secret) {
      reqHeaders[SIGNATURE_HEADER] = signConnectorPayload(rawBody, secret, signAt);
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

test('GET /healthz is unauthenticated and exposes no secrets', async () => {
  await withServer({ env: makeTenantEnv() }, async (baseUrl) => {
    const res = await sendRequest(baseUrl, 'GET', '/healthz', { secret: null });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json, {
      status: 'ok',
      service: 'picpeak-lab-connector',
      contractVersion: '1.0'
    });
  });
});

test('HMAC verification rejects missing, wrong-secret, and expired signatures with 401', async () => {
  const fixedNow = 1760000000;
  const { adapter } = createMockProdigiAdapter();
  await withServer(
    {
      env: makeTenantEnv(),
      adapterRegistry: createAdapterRegistry({ prodigi: adapter, whcc: whccAdapter }),
      nowSeconds: () => fixedNow
    },
    async (baseUrl) => {
      const missing = await sendRequest(baseUrl, 'GET', '/v1/capabilities', { secret: null });
      assert.equal(missing.statusCode, 401);
      assert.equal(validateErrorResponse(missing.json).code, 'INVALID_SIGNATURE');

      const wrongSecret = await sendRequest(baseUrl, 'GET', '/v1/capabilities', {
        secret: WEBHOOK_SECRET,
        signAt: fixedNow
      });
      assert.equal(wrongSecret.statusCode, 401);
      assert.equal(validateErrorResponse(wrongSecret.json).code, 'INVALID_SIGNATURE');

      const expired = await sendRequest(baseUrl, 'GET', '/v1/capabilities', {
        secret: OUTBOUND_SECRET,
        signAt: fixedNow - 301
      });
      assert.equal(expired.statusCode, 401);
      assert.equal(validateErrorResponse(expired.json).code, 'INVALID_SIGNATURE');

      const valid = await sendRequest(baseUrl, 'GET', '/v1/capabilities', {
        secret: OUTBOUND_SECRET,
        signAt: fixedNow
      });
      assert.equal(valid.statusCode, 200);
      assert.equal(valid.json.mode, 'test');
    }
  );
});

test('POST /v1/quotes, /v1/submissions, and /cancel enforce 422 MODE_MISMATCH', async () => {
  const { adapter, calls } = createMockProdigiAdapter();
  await withServer(
    {
      env: makeTenantEnv({ LAB_MODE: 'test' }),
      adapterRegistry: createAdapterRegistry({ prodigi: adapter, whcc: whccAdapter })
    },
    async (baseUrl) => {
      const quoteRes = await sendRequest(baseUrl, 'POST', '/v1/quotes', {
        body: makeQuoteRequest({ mode: 'live' })
      });
      assert.equal(quoteRes.statusCode, 422);
      assert.equal(validateErrorResponse(quoteRes.json).code, 'MODE_MISMATCH');

      const subRes = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
        headers: { [IDEMPOTENCY_HEADER]: 'idem-key-mode-mismatch-01' },
        body: makeSubmissionRequest({ mode: 'live' })
      });
      assert.equal(subRes.statusCode, 422);
      assert.equal(validateErrorResponse(subRes.json).code, 'MODE_MISMATCH');
      assert.equal(calls.createSubmission, 0);

      const cancelRes = await sendRequest(
        baseUrl,
        'POST',
        `/v1/submissions/${crypto.randomUUID()}/cancel`,
        { body: { contractVersion: CONTRACT_VERSION, mode: 'live' } }
      );
      assert.equal(cancelRes.statusCode, 422);
      assert.equal(validateErrorResponse(cancelRes.json).code, 'MODE_MISMATCH');
      assert.equal(calls.cancelSubmission, 0);
    }
  );
});

test('POST /v1/submissions handles exact replay (200) and 409 IDEMPOTENCY_CONFLICT', async () => {
  const { adapter, calls } = createMockProdigiAdapter();
  await withServer(
    {
      env: makeTenantEnv(),
      adapterRegistry: createAdapterRegistry({ prodigi: adapter, whcc: whccAdapter })
    },
    async (baseUrl) => {
      const idemKey = 'idem-key-replay-test-0001';
      const payload = makeSubmissionRequest();

      const first = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
        headers: { [IDEMPOTENCY_HEADER]: idemKey },
        body: payload
      });
      assert.equal(first.statusCode, 201);
      assert.equal(first.json.status, 'accepted');
      assert.equal(calls.createSubmission, 1);

      // Exact replay returns 200 with cached payload without calling adapter again.
      const replay = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
        headers: { [IDEMPOTENCY_HEADER]: idemKey },
        body: payload
      });
      assert.equal(replay.statusCode, 200);
      assert.deepEqual(replay.json, first.json);
      assert.equal(calls.createSubmission, 1);

      // Different payload under same Idempotency-Key returns 409 IDEMPOTENCY_CONFLICT.
      const conflict = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
        headers: { [IDEMPOTENCY_HEADER]: idemKey },
        body: { ...payload, shippingServiceCode: 'Express' }
      });
      assert.equal(conflict.statusCode, 409);
      assert.equal(validateErrorResponse(conflict.json).code, 'IDEMPOTENCY_CONFLICT');
      assert.equal(calls.createSubmission, 1);

      // Missing Idempotency-Key returns 400 INVALID_IDEMPOTENCY_KEY.
      const missingKey = await sendRequest(baseUrl, 'POST', '/v1/submissions', {
        body: payload
      });
      assert.equal(missingKey.statusCode, 400);
      assert.equal(validateErrorResponse(missingKey.json).code, 'INVALID_IDEMPOTENCY_KEY');
    }
  );
});

test('POST /v1/quotes rejects unknown fields and GET/POST submission routes enforce status codes', async () => {
  const { adapter } = createMockProdigiAdapter({
    async getSubmission() {
      return null;
    }
  });
  await withServer(
    {
      env: makeTenantEnv(),
      adapterRegistry: createAdapterRegistry({ prodigi: adapter, whcc: whccAdapter })
    },
    async (baseUrl) => {
      const unknownField = await sendRequest(baseUrl, 'POST', '/v1/quotes', {
        body: { ...makeQuoteRequest(), surprise: true }
      });
      assert.equal(unknownField.statusCode, 400);
      assert.equal(validateErrorResponse(unknownField.json).code, 'VALIDATION_ERROR');

      const badJson = await sendRequest(baseUrl, 'POST', '/v1/quotes', { body: '{not-json' });
      assert.equal(badJson.statusCode, 400);
      assert.equal(validateErrorResponse(badJson.json).code, 'INVALID_JSON');

      const notFound = await sendRequest(baseUrl, 'GET', `/v1/submissions/${crypto.randomUUID()}`);
      assert.equal(notFound.statusCode, 404);
      assert.equal(validateErrorResponse(notFound.json).code, 'NOT_FOUND');

      const badMethod = await sendRequest(baseUrl, 'POST', '/v1/capabilities', { body: {} });
      assert.equal(badMethod.statusCode, 405);
      assert.equal(validateErrorResponse(badMethod.json).code, 'METHOD_NOT_ALLOWED');
    }
  );
});

test('Adapter returning mismatched mode is rejected with 422 MODE_MISMATCH', async () => {
  const { adapter } = createMockProdigiAdapter({
    async getCapabilities() {
      return {
        contractVersion: CONTRACT_VERSION,
        mode: 'live',
        providerLabel: 'Faulty',
        capabilities: {
          quote: true,
          cancel: true,
          statusPoll: true,
          requireSignedArtworkFetch: false,
          maxArtworkBytes: 268435456,
          formats: ['jpeg'],
          colourSpaces: ['srgb'],
          addressFields: ['name', 'line1', 'city', 'postalCode', 'country']
        },
        webhookEvents: ['submission.accepted']
      };
    }
  });
  await withServer(
    {
      env: makeTenantEnv({ LAB_MODE: 'test' }),
      adapterRegistry: createAdapterRegistry({ prodigi: adapter, whcc: whccAdapter })
    },
    async (baseUrl) => {
      const res = await sendRequest(baseUrl, 'GET', '/v1/capabilities');
      assert.equal(res.statusCode, 422);
      assert.equal(validateErrorResponse(res.json).code, 'MODE_MISMATCH');
    }
  );
});

test('unimplemented adapter stub returns 501 NOT_IMPLEMENTED across all v1 endpoints', async () => {
  const { adapter: prodigi } = createMockProdigiAdapter();
  const stubRegistry = createAdapterRegistry({
    prodigi,
    whcc: createNotImplementedAdapter('whcc')
  });
  await withServer(
    { env: makeTenantEnv({ LAB_PROVIDER: 'whcc' }), adapterRegistry: stubRegistry },
    async (baseUrl) => {
      const id = crypto.randomUUID();
      const responses = await Promise.all([
        sendRequest(baseUrl, 'GET', '/v1/capabilities'),
        sendRequest(baseUrl, 'POST', '/v1/quotes', { body: makeQuoteRequest() }),
        sendRequest(baseUrl, 'POST', '/v1/submissions', {
          headers: { [IDEMPOTENCY_HEADER]: 'idem-key-whcc-stub-0001' },
          body: makeSubmissionRequest({ submissionId: id })
        }),
        sendRequest(baseUrl, 'GET', `/v1/submissions/${id}`),
        sendRequest(baseUrl, 'POST', `/v1/submissions/${id}/cancel`, {
          body: { contractVersion: CONTRACT_VERSION, mode: 'test' }
        })
      ]);

      for (const res of responses) {
        assert.equal(res.statusCode, 501);
        assert.equal(validateErrorResponse(res.json).code, 'NOT_IMPLEMENTED');
      }
    }
  );
});
