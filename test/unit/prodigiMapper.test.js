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

test('normalizeProdigiIdempotencyKey enforces Prodigi 100-char limit deterministically', () => {
  const shortKey = 'idem-short-key-012345';
  assert.equal(normalizeProdigiIdempotencyKey(shortKey), shortKey);

  const longKey = 'k'.repeat(128);
  const hashed1 = normalizeProdigiIdempotencyKey(longKey);
  const hashed2 = normalizeProdigiIdempotencyKey(longKey);
  assert.equal(hashed1, hashed2);
  assert.ok(hashed1.length <= 100);
  assert.match(hashed1, /^pp-[a-f0-9]{64}$/);

  // Keys already starting with "pp-" are also hashed to prevent collision with hashed keys.
  const literalPrefixKey = `pp-${'a'.repeat(64)}`;
  const hashedPrefix = normalizeProdigiIdempotencyKey(literalPrefixKey);
  assert.notEqual(hashedPrefix, literalPrefixKey);
  assert.match(hashedPrefix, /^pp-[a-f0-9]{64}$/);
});

test('sanitizeTrackingUrl enforces https-only, length <= 512, and no credentials', () => {
  assert.equal(sanitizeTrackingUrl('https://tracking.example/123'), 'https://tracking.example/123');
  assert.equal(sanitizeTrackingUrl('http://tracking.example/123'), undefined);
  assert.equal(sanitizeTrackingUrl('https://user:pass@tracking.example/123'), undefined);
  assert.equal(sanitizeTrackingUrl(`https://tracking.example/${'a'.repeat(512)}`), undefined);
  assert.equal(sanitizeTrackingUrl('https://tracking.example/bad\nurl'), undefined);
});

test('normalizeIsoTimestamp normalizes microsecond timestamps to ISO-8601 milliseconds', () => {
  assert.equal(
    normalizeIsoTimestamp('2026-12-23T12:00:00.123456Z', '2026-01-01T00:00:00.000Z'),
    '2026-12-23T12:00:00.123Z'
  );
  assert.equal(
    normalizeIsoTimestamp('not-a-date', '2026-01-01T00:00:00.000Z'),
    '2026-01-01T00:00:00.000Z'
  );
});

test('quote mapping produces deterministic quoteId, 15m expiry, and flags omitted tax as estimate', () => {
  const quoteReq = {
    contractVersion: '1.0',
    mode: 'test',
    currencyHint: 'EUR',
    recipient: { name: 'Ada', line1: '1 St', city: 'Dublin', postalCode: 'D01', country: 'IE' },
    shippingServiceCode: 'Standard',
    items: [
      {
        orderItemIndex: 0,
        externalProductCode: 'GLOBAL-PAP-4X6',
        externalOptions: { finish: 'lustre', printArea: 'front' },
        quantity: 2
      }
    ]
  };
  const prodigiReq = mapQuoteRequestToProdigi(quoteReq);
  assert.deepEqual(prodigiReq.items[0].assets, [{ printArea: 'front' }]);
  assert.deepEqual(prodigiReq.items[0].attributes, { finish: 'lustre' });

  const nowMs = Date.parse('2026-12-23T12:00:00.000Z');
  const prodigiResp = {
    quotes: [
      {
        shipmentMethod: 'Standard',
        costSummary: {
          items: { amount: '9.00', currency: 'EUR' },
          shipping: { amount: '4.25', currency: 'EUR' }
        }
      }
    ]
  };
  const q1 = validateQuoteResponse(mapProdigiQuoteResponseToV1(prodigiResp, quoteReq, { mode: 'test', nowMs }));
  const q2 = validateQuoteResponse(mapProdigiQuoteResponseToV1(prodigiResp, quoteReq, { mode: 'test', nowMs }));

  assert.equal(q1.quoteId, q2.quoteId);
  assert.match(q1.quoteId, /^prodigi-q-[a-f0-9]{16}$/);
  assert.equal(q1.itemsTotalMinor, 900);
  assert.equal(q1.shippingMinor, 425);
  assert.equal(q1.taxMinor, 0);
  assert.equal(q1.totalMinor, 1325);
  assert.equal(q1.isEstimate, true);
  assert.ok(q1.warnings.length >= 1);
  assert.equal(q1.expiresAt, '2026-12-23T12:15:00.000Z');

  // Fallback to quotes[0] on shipping method mismatch emits a warning.
  const mismatchedResp = {
    quotes: [
      {
        shipmentMethod: 'Express',
        costSummary: {
          items: { amount: '9.00', currency: 'EUR' },
          shipping: { amount: '8.00', currency: 'EUR' },
          totalTax: { amount: '3.91', currency: 'EUR' },
          totalCost: { amount: '20.91', currency: 'EUR' }
        }
      }
    ]
  };
  const fallbackQuote = validateQuoteResponse(
    mapProdigiQuoteResponseToV1(mismatchedResp, quoteReq, { mode: 'test', nowMs })
  );
  assert.ok(fallbackQuote.warnings.some((w) => /fell back to "Express"/.test(w)));
});

test('submission status roll-up maps partial dispatch, line failures, and strips http tracking URLs', () => {
  const submissionId = crypto.randomUUID();
  const order = {
    id: 'ord_1',
    lastUpdated: '2026-12-23T12:00:00.987654Z',
    status: {
      stage: 'InProgress',
      details: { downloadAssets: 'Complete', inProduction: 'InProgress' },
      issues: [{ objectId: 'itm_2', errorCode: 'ASSET_ERROR', description: 'Corrupt image' }]
    },
    items: [
      { id: 'itm_1', merchantReference: '0', copies: 1, status: 'Complete' },
      { id: 'itm_2', merchantReference: '1', copies: 1, status: 'Error' }
    ],
    shipments: [
      {
        id: 'shp_1',
        carrier: { name: 'DHL' },
        tracking: { number: 'TRK-1', url: 'http://insecure.example/TRK-1' },
        dispatchDate: '2026-12-23T13:00:00Z',
        status: 'Shipped',
        items: [{ itemId: 'itm_1', quantity: 1 }]
      }
    ]
  };

  const mapped = validateSubmissionStatusResponse(
    mapProdigiOrderToSubmissionStatusResponse(order, { mode: 'test', submissionId })
  );
  assert.equal(mapped.status, 'partially_dispatched');
  assert.equal(mapped.externalOrders[0].lineAllocations[0].status, 'dispatched');
  assert.equal(mapped.externalOrders[0].lineAllocations[1].status, 'failed');
  assert.equal(mapped.shipments.length, 1);
  assert.equal(mapped.shipments[0].trackingUrl, undefined);
  assert.equal(mapped.updatedAt, '2026-12-23T12:00:00.987Z');

  // stage === 'Complete' must NOT mark unshipped lines as dispatched.
  const partiallyUnshipped = validateSubmissionStatusResponse(
    mapProdigiOrderToSubmissionStatusResponse(
      {
        id: 'ord_2',
        lastUpdated: '2026-12-23T12:00:00.000Z',
        status: { stage: 'Complete', details: { downloadAssets: 'Complete', inProduction: 'Complete' }, issues: [] },
        items: [
          { id: 'itm_1', merchantReference: '0', copies: 1, status: 'Complete' },
          { id: 'itm_2', merchantReference: '1', copies: 1, status: 'Complete' }
        ],
        shipments: [
          {
            id: 'shp_1',
            carrier: { name: 'DHL' },
            tracking: { number: 'TRK-1', url: 'https://tracking.example/TRK-1' },
            dispatchDate: '2026-12-23T13:00:00Z',
            status: 'Shipped',
            items: [{ itemId: 'itm_1', quantity: 1 }]
          }
        ]
      },
      { mode: 'test', submissionId }
    )
  );
  assert.equal(partiallyUnshipped.status, 'partially_dispatched');
  assert.equal(partiallyUnshipped.externalOrders[0].lineAllocations[0].status, 'dispatched');
  assert.equal(partiallyUnshipped.externalOrders[0].lineAllocations[1].status, 'in_production');
});

test('mapSubmissionRequestToProdigi encodes item merchantReference and respects resolvedArtwork override', () => {
  const req = {
    submissionId: crypto.randomUUID(),
    shippingServiceCode: 'Standard',
    recipient: { name: 'Ada', line1: '1 St', city: 'Dublin', postalCode: 'D01', country: 'IE' },
    items: [
      {
        orderItemIndex: 2,
        externalProductCode: 'GLOBAL-PAP-4X6',
        externalOptions: { finish: 'matte', printArea: 'default', sizing: 'crop' },
        quantity: 3,
        artwork: { url: 'https://orig.example/art.jpg' }
      }
    ]
  };
  const prodigi = mapSubmissionRequestToProdigi(req, {
    idempotencyKey: 'k'.repeat(120),
    resolvedArtwork: [{ orderItemIndex: 2, url: 'https://proxy.example/art.jpg' }]
  });
  assert.equal(prodigi.merchantReference, req.submissionId);
  assert.equal(prodigi.items[0].merchantReference, '2');
  assert.equal(prodigi.items[0].sizing, 'crop');
  assert.equal(prodigi.items[0].assets[0].url, 'https://proxy.example/art.jpg');
  assert.ok(prodigi.idempotencyKey.length <= 100);
});

test('mapProdigiError classifies domain errors with auth precedence and word boundaries', () => {
  const apiKey = 'secret-key-999';
  assert.equal(
    mapProdigiError(401, { message: 'Invalid sku token' }, { apiKey }).code,
    'INVALID_API_KEY'
  );
  assert.equal(
    mapProdigiError(403, { message: 'Insufficient funds' }, { apiKey }).code,
    'INVALID_API_KEY'
  );
  assert.equal(
    mapProdigiError(400, { failures: { items: ['Unknown SKU "FOO"'] } }, { apiKey }).code,
    'UNKNOWN_SKU'
  );
  // Word boundaries prevent false positives ("refund", "reproduction", "askuser").
  assert.equal(
    mapProdigiError(400, { message: 'Please contact askuser for refund of reproduction' }, { apiKey, fallbackCode: 'SUBMISSION_REJECTED' }).code,
    'SUBMISSION_REJECTED'
  );
  assert.equal(
    mapProdigiError(400, { failures: { country: ['Invalid destination country'] } }, { apiKey }).code,
    'INVALID_ADDRESS'
  );
  assert.equal(
    mapProdigiError(400, { message: 'Insufficient account balance' }, { apiKey }).code,
    'PAYMENT_FAILED'
  );
  const redacted = mapProdigiError(500, { message: `bad ${apiKey}` }, { apiKey });
  assert.equal(redacted.message.includes(apiKey), false);
  assert.equal(redacted.message.includes('[REDACTED]'), true);
});
