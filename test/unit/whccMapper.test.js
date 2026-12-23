'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  majorToMinorUnits,
  normalizeWhccIdempotencyKey,
  sanitizeTrackingUrl,
  mapQuoteRequestToWhcc,
  mapWhccQuoteResponseToV1,
  mapSubmissionRequestToWhcc,
  mapWhccOrderToSubmissionResponse,
  mapWhccOrderToSubmissionStatusResponse,
  mapWhccError
} = require('../../src/adapters/whcc/mapper');
const {
  validateQuoteResponse,
  validateSubmissionResponse,
  validateSubmissionStatusResponse
} = require('../../src/contract/schema');

test('majorToMinorUnits converts decimal strings accurately without float drift', () => {
  assert.equal(majorToMinorUnits('1.75', 'USD'), 175);
  assert.equal(majorToMinorUnits('1.005', 'USD'), 101);
  assert.equal(majorToMinorUnits('1200', 'JPY'), 1200);
  assert.equal(majorToMinorUnits('2.345', 'KWD'), 2345);
});

test('normalizeWhccIdempotencyKey enforces <=100 chars and hashes wh- prefix', () => {
  assert.equal(normalizeWhccIdempotencyKey('idem-whcc-short-01'), 'idem-whcc-short-01');
  const prefixed = `wh-${'a'.repeat(64)}`;
  assert.notEqual(normalizeWhccIdempotencyKey(prefixed), prefixed);
  assert.match(normalizeWhccIdempotencyKey('k'.repeat(128)), /^wh-[a-f0-9]{64}$/);
});

test('quote mapping produces deterministic whcc-q-* id and flags omitted tax', () => {
  const quoteReq = {
    contractVersion: '1.0',
    mode: 'test',
    currencyHint: 'USD',
    recipient: { name: 'Ada', line1: '100 Main St', city: 'Minneapolis', region: 'MN', postalCode: '55401', country: 'US' },
    shippingServiceCode: 'Standard',
    items: [
      { orderItemIndex: 0, externalProductCode: 'WHCC-PHOTO-4X6', externalOptions: { paper: 'lustre' }, quantity: 2 }
    ]
  };
  const whccReq = mapQuoteRequestToWhcc(quoteReq);
  assert.equal(whccReq.orderItems[0].productUID, 'WHCC-PHOTO-4X6');
  assert.equal(whccReq.shipTo.Country, 'US');

  const nowMs = Date.parse('2026-12-23T13:00:00.000Z');
  const q = validateQuoteResponse(
    mapWhccQuoteResponseToV1(
      { currency: 'USD', subtotal: '3.50', shippingCost: '5.95' },
      quoteReq,
      { mode: 'test', nowMs }
    )
  );
  assert.match(q.quoteId, /^whcc-q-[a-f0-9]{16}$/);
  assert.equal(q.itemsTotalMinor, 350);
  assert.equal(q.shippingMinor, 595);
  assert.equal(q.taxMinor, 0);
  assert.equal(q.totalMinor, 945);
  assert.equal(q.isEstimate, true);
  assert.ok(q.warnings.length >= 1);
  assert.equal(q.expiresAt, '2026-12-23T13:15:00.000Z');
});

test('submission mapping uses resolvedArtwork override and status roll-up strips http trackingUrl', () => {
  const submissionId = crypto.randomUUID();
  const mappedReq = mapSubmissionRequestToWhcc(
    {
      submissionId,
      shippingServiceCode: 'Standard',
      recipient: { name: 'Ada', line1: '100 Main', city: 'Minneapolis', postalCode: '55401', country: 'US' },
      items: [
        {
          orderItemIndex: 0,
          externalProductCode: 'WHCC-PHOTO-4X6',
          externalOptions: { paper: 'lustre' },
          quantity: 1,
          artwork: { url: 'https://orig.example/a.jpg', sha256: 'a'.repeat(64), mimeType: 'image/jpeg' }
        }
      ]
    },
    {
      idempotencyKey: 'idem-whcc-map-0001',
      resolvedArtwork: [{ orderItemIndex: 0, url: 'https://proxy.example/a.jpg' }]
    }
  );
  assert.equal(mappedReq.merchantReference, submissionId);
  assert.equal(mappedReq.orderItems[0].itemAssets[0].filePath, 'https://proxy.example/a.jpg');

  const status = validateSubmissionStatusResponse(
    mapWhccOrderToSubmissionStatusResponse(
      {
        orderId: 'whcc_1',
        status: 'shipped',
        updatedAt: '2026-12-23T13:00:00.123456Z',
        orderItems: [
          { id: 'wi_1', lineItemRef: '0', quantity: 1, status: 'shipped' },
          { id: 'wi_2', lineItemRef: '1', quantity: 1, status: 'in_production' }
        ],
        packages: [
          {
            packageId: 'pkg_1',
            carrier: 'UPS',
            trackingNumber: '1Z999',
            trackingUrl: 'http://insecure.example/1Z999',
            shippedAt: '2026-12-23T14:00:00Z',
            status: 'Shipped',
            items: [{ itemId: 'wi_1', quantity: 1 }]
          }
        ]
      },
      { mode: 'test', submissionId }
    )
  );
  assert.equal(status.status, 'partially_dispatched');
  assert.equal(status.shipments[0].trackingUrl, undefined);
  assert.equal(status.updatedAt, '2026-12-23T13:00:00.123Z');
  assert.equal(sanitizeTrackingUrl('https://ups.example/1Z'), 'https://ups.example/1Z');
});

test('mapWhccError prioritizes auth codes, uses word boundaries, and redacts token', () => {
  const token = 'secret-whcc-bearer';
  assert.equal(mapWhccError(401, { message: 'bad productUID' }, { apiKey: token }).code, 'INVALID_API_KEY');
  assert.equal(mapWhccError(400, { message: 'Unknown productUID "X"' }, { apiKey: token }).code, 'UNKNOWN_SKU');
  assert.equal(mapWhccError(400, { message: 'Invalid shipTo country' }, { apiKey: token }).code, 'INVALID_ADDRESS');
  assert.equal(mapWhccError(400, { message: 'Declined credit card' }, { apiKey: token }).code, 'PAYMENT_FAILED');
  assert.equal(mapWhccError(400, { message: 'Insufficient funds' }, { apiKey: token }).code, 'PAYMENT_FAILED');
  assert.equal(mapWhccError(400, { message: 'Low account balance' }, { apiKey: token }).code, 'PAYMENT_FAILED');
  assert.equal(
    mapWhccError(400, { message: 'reproduction issue' }, { apiKey: token, fallbackCode: 'SUBMISSION_REJECTED' }).code,
    'SUBMISSION_REJECTED'
  );
  const redacted = mapWhccError(500, { message: `leaked ${token}` }, { apiKey: token });
  assert.equal(redacted.message.includes(token), false);
  assert.equal(redacted.message.includes('[REDACTED]'), true);
});

test('mapWhccOrderInternals separates item.id and lineItemRef maps to avoid collisions', () => {
  const submissionId = crypto.randomUUID();
  const status = validateSubmissionStatusResponse(
    mapWhccOrderToSubmissionStatusResponse(
      {
        orderId: 'whcc_collision',
        status: 'in_production',
        updatedAt: '2026-12-23T13:00:00.000Z',
        orderItems: [
          { id: '2', lineItemRef: '0', quantity: 1, status: 'in_production' },
          { id: '99', lineItemRef: '2', quantity: 1, status: 'in_production' }
        ],
        packages: [
          {
            packageId: 'pkg_id_match',
            carrier: 'UPS',
            trackingNumber: '1Z-ID',
            shippedAt: '2026-12-23T14:00:00Z',
            status: 'Shipped',
            items: [{ itemId: '2', quantity: 1 }]
          }
        ]
      },
      { mode: 'test', submissionId }
    )
  );
  assert.equal(status.shipments[0].items[0].orderItemIndex, 0);
  assert.equal(status.externalOrders[0].lineAllocations[0].status, 'dispatched');
  assert.equal(status.externalOrders[0].lineAllocations[1].status, 'in_production');
});

test('order errorCode and errorMessage are redacted and stripped of control chars', () => {
  const token = 'whcc-order-secret-token';
  const submissionId = crypto.randomUUID();
  const rejected = validateSubmissionResponse(
    mapWhccOrderToSubmissionResponse(
      {
        orderId: 'whcc_rej',
        status: 'rejected',
        errorCode: `BAD\nCODE_${token}`,
        errorMessage: `Failed\twith\r\n${token}`
      },
      { mode: 'test', submissionId, apiKey: token }
    )
  );
  assert.equal(rejected.rejectionCode.includes(token), false);
  assert.equal(rejected.rejectionCode.includes('\n'), false);
  assert.equal(rejected.rejectionMessage.includes(token), false);
  assert.equal(rejected.rejectionMessage.includes('[REDACTED]'), true);
});

test('presets/whcc-us-standard.v1.json conforms to presets/schema.json', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const schema = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../presets/schema.json'), 'utf8'));
  const preset = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../presets/whcc-us-standard.v1.json'), 'utf8'));
  const allowedTop = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(preset)) {
    assert.ok(allowedTop.has(key), `Unexpected top-level preset key: ${key}`);
  }
  for (const reqKey of schema.required) {
    assert.ok(Object.prototype.hasOwnProperty.call(preset, reqKey), `Missing preset key: ${reqKey}`);
  }
  assert.equal(preset.contractVersion, schema.properties.contractVersion.const);
  assert.equal(preset.provider, 'whcc');
  assert.ok(Array.isArray(preset.shippingServices) && preset.shippingServices.length >= 1);
  assert.ok(Array.isArray(preset.mappings) && preset.mappings.length >= 1);
  const allowedMapping = new Set(Object.keys(schema.properties.mappings.items.properties));
  for (const m of preset.mappings) {
    for (const key of Object.keys(m)) {
      assert.ok(allowedMapping.has(key), `Unexpected mapping key: ${key}`);
    }
    for (const reqKey of schema.properties.mappings.items.required) {
      assert.ok(Object.prototype.hasOwnProperty.call(m, reqKey), `Missing mapping key: ${reqKey}`);
    }
  }
});
