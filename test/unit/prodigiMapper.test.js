'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  majorToMinorUnits,
  normalizeProdigiIdempotencyKey,
  normalizeIsoTimestamp,
  sanitizeTrackingUrl,
  mapQuoteRequestToProdigi,
  mapProdigiQuoteResponseToV1,
  mapSubmissionRequestToProdigi,
  mapProdigiOrderToSubmissionStatusResponse,
  mapProdigiError
} = require('../../src/adapters/prodigi/mapper');
const {
  validateQuoteResponse,
  validateSubmissionStatusResponse
} = require('../../src/contract/schema');
const { ConnectorError } = require('../../src/contract/errors');

test('majorToMinorUnits performs exact BigInt conversion without floating-point drift', () => {
  assert.equal(majorToMinorUnits('0', 'EUR'), 0);
  assert.equal(majorToMinorUnits('19.99', 'EUR'), 1999);
  assert.equal(majorToMinorUnits('1.1', 'USD'), 110);
  assert.equal(majorToMinorUnits('1.005', 'GBP'), 101);
  assert.equal(majorToMinorUnits('1200', 'JPY'), 1200);
  assert.equal(majorToMinorUnits('1200.6', 'JPY'), 1201);
  assert.equal(majorToMinorUnits('1.234', 'KWD'), 1234);

  assert.throws(() => majorToMinorUnits('-5.00', 'EUR'), ConnectorError);
  assert.throws(() => majorToMinorUnits('NaN', 'EUR'), ConnectorError);
  assert.throws(() => majorToMinorUnits('12.34abc', 'EUR'), ConnectorError);
});

test('normalizeProdigiIdempotencyKey enforces 100-char limit and hashes pp- prefix', () => {
  assert.equal(normalizeProdigiIdempotencyKey('idem-short-key-012345'), 'idem-short-key-012345');
  assert.match(normalizeProdigiIdempotencyKey('k'.repeat(128)), /^pp-[a-f0-9]{64}$/);
  const literalPrefix = `pp-${'a'.repeat(64)}`;
  assert.notEqual(normalizeProdigiIdempotencyKey(literalPrefix), literalPrefix);
});

test('sanitizeTrackingUrl and normalizeIsoTimestamp enforce strict v1 rules', () => {
  assert.equal(sanitizeTrackingUrl('https://tracking.example/123'), 'https://tracking.example/123');
  assert.equal(sanitizeTrackingUrl('http://tracking.example/123'), undefined);
  assert.equal(sanitizeTrackingUrl('https://user:pass@tracking.example/123'), undefined);
  assert.equal(
    normalizeIsoTimestamp('2026-12-23T14:40:00.1234567+00:00', '2026-01-01T00:00:00.000Z'),
    '2026-12-23T14:40:00.123Z'
  );
});

test('v5 quote mapping uses catalogueVariantId, shippingAddress.countryCode, and handles omitted tax', () => {
  const quoteReq = {
    contractVersion: '1.0',
    mode: 'test',
    currencyHint: 'EUR',
    recipient: { name: 'Ada', line1: '1 St', city: 'Dublin', postalCode: 'D01', country: 'IE' },
    shippingServiceCode: 'Standard',
    items: [
      { orderItemIndex: 0, externalProductCode: 'GLOBAL-PAP-4X6', externalOptions: { printArea: 'default' }, quantity: 1 }
    ]
  };
  const v5Req = mapQuoteRequestToProdigi(quoteReq);
  assert.equal(v5Req.shippingAddress.countryCode, 'IE');
  assert.equal(v5Req.currency, 'EUR');
  assert.equal(v5Req.items[0].catalogueVariantId, 'GLOBAL-PAP-4X6');

  const nowMs = Date.parse('2026-12-23T14:00:00.000Z');
  const q = validateQuoteResponse(
    mapProdigiQuoteResponseToV1(
      {
        data: {
          items: { amount: '3.00', currency: 'EUR' },
          shipping: { amount: '8.55', currency: 'EUR' }
        }
      },
      quoteReq,
      { mode: 'test', nowMs }
    )
  );
  assert.match(q.quoteId, /^prodigi-q-[a-f0-9]{16}$/);
  assert.equal(q.itemsTotalMinor, 300);
  assert.equal(q.shippingMinor, 855);
  assert.equal(q.taxMinor, 0);
  assert.equal(q.totalMinor, 1155);
  assert.equal(q.isEstimate, true);
  assert.equal(q.expiresAt, '2026-12-23T14:15:00.000Z');
});

test('v5 submission request sets submit: true and status roll-up maps partial dispatch & strips http trackingUrl', () => {
  const submissionId = crypto.randomUUID();
  const req = mapSubmissionRequestToProdigi(
    {
      submissionId,
      shippingServiceCode: 'Standard',
      recipient: { name: 'Ada', line1: '1 St', city: 'Dublin', postalCode: 'D01', country: 'IE' },
      items: [
        {
          orderItemIndex: 2,
          externalProductCode: 'GLOBAL-PAP-4X6',
          externalOptions: { printArea: 'default', sizing: 'crop' },
          quantity: 1,
          artwork: { url: 'https://orig.example/art.jpg' }
        }
      ]
    },
    { resolvedArtwork: [{ orderItemIndex: 2, url: 'https://proxy.example/art.jpg' }] }
  );
  assert.equal(req.submit, true);
  assert.equal(req.items[0].catalogueVariantId, 'GLOBAL-PAP-4X6');
  assert.equal(req.items[0].assets[0].url, 'https://proxy.example/art.jpg');

  const status = validateSubmissionStatusResponse(
    mapProdigiOrderToSubmissionStatusResponse(
      {
        id: '1227168',
        status: 'in_progress',
        updatedAt: '2026-12-23T14:40:00.9876543+00:00',
        items: [
          { id: '101', merchantReference: '0', quantity: 1, status: 'complete' },
          { id: '102', merchantReference: '1', quantity: 1, status: 'pending' }
        ],
        shipments: [
          {
            id: 'shp_1',
            carrier: { name: 'Spring' },
            tracking: { number: 'TRK-1', url: 'http://insecure.example/TRK-1' },
            dispatchDate: '2026-12-23T15:00:00Z',
            items: [{ itemId: '101', quantity: 1 }]
          }
        ],
        issues: [{ code: 'fulfilment_issue', severity: 'error', message: 'Item 102, print area default failed' }]
      },
      { mode: 'test', submissionId }
    )
  );
  assert.equal(status.status, 'partially_dispatched');
  assert.equal(status.externalOrders[0].lineAllocations[0].status, 'dispatched');
  assert.equal(status.externalOrders[0].lineAllocations[1].status, 'failed');
  assert.equal(status.shipments[0].trackingUrl, undefined);
  assert.equal(status.updatedAt, '2026-12-23T14:40:00.987Z');
});

test('mapProdigiError classifies v5 issues[] with auth precedence, word boundaries, and redaction', () => {
  const apiKey = 'sandbox_secret_999';
  assert.equal(mapProdigiError(401, { message: 'Invalid catalogueVariantId' }, { apiKey }).code, 'INVALID_API_KEY');
  assert.equal(
    mapProdigiError(400, { message: 'Invalid', issues: [{ field: 'items[0].catalogueVariantId', message: 'No product found' }] }, { apiKey }).code,
    'UNKNOWN_SKU'
  );
  assert.equal(
    mapProdigiError(400, { issues: [{ field: 'shippingAddress.countryCode', message: 'Unsupported country' }] }, { apiKey }).code,
    'INVALID_ADDRESS'
  );
  assert.equal(
    mapProdigiError(400, { message: 'refund of reproduction' }, { apiKey, fallbackCode: 'SUBMISSION_REJECTED' }).code,
    'SUBMISSION_REJECTED'
  );
  const redacted = mapProdigiError(500, { message: `bad ${apiKey}` }, { apiKey });
  assert.equal(redacted.message.includes(apiKey), false);
  assert.equal(redacted.message.includes('[REDACTED]'), true);
});
