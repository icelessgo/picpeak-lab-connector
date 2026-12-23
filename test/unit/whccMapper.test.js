'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  majorToMinorUnits,
  normalizeWhccIdempotencyKey,
  sanitizeTrackingUrl,
  parseWhccShipping,
  mapAddressToWhcc,
  mapItemsToConfiguredProducts,
  mapBasketPayloadToWhcc,
  mapWhccCalculateResponseToV1,
  mapWhccSubmissionToCreateResponse,
  mapWhccSubmissionToStatusResponse,
  mapWhccError
} = require('../../src/adapters/whcc/mapper');
const {
  validateQuoteResponse,
  validateSubmissionResponse,
  validateSubmissionStatusResponse
} = require('../../src/contract/schema');

test('majorToMinorUnits converts decimal strings accurately without float drift', () => {
  assert.equal(majorToMinorUnits('1.25', 'USD'), 125);
  assert.equal(majorToMinorUnits('12.11', 'USD'), 1211);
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

test('parseWhccShipping and mapAddressToWhcc follow WHCC 2026-10 Model130/Model136', () => {
  assert.deepEqual(parseWhccShipping('dropship_lowest_cost'), { type: 'dropship', priority: 'dropship_lowest_cost' });
  assert.deepEqual(parseWhccShipping('studio_overnight'), { type: 'studio', priority: 'studio_overnight' });
  assert.deepEqual(parseWhccShipping('dropship'), { type: 'dropship' });
  assert.deepEqual(parseWhccShipping('studio'), { type: 'studio' });

  const addr = mapAddressToWhcc({
    name: 'Ada',
    line1: '2840 Lone Oak Parkway',
    line2: 'Suite 2',
    city: 'Eagan',
    region: 'MN',
    postalCode: '55121',
    country: 'US',
    phone: '6515551234',
    email: 'ada@example.test'
  });
  assert.deepEqual(addr, {
    name: 'Ada',
    addr1: '2840 Lone Oak Parkway',
    addr2: 'Suite 2',
    city: 'Eagan',
    state: 'MN',
    zip: '55121',
    country: 'US',
    phone: '6515551234',
    email: 'ada@example.test'
  });
});

test('mapWhccCalculateResponseToV1 maps real WHCC 2026-10 tax-included totalPrice cleanly', () => {
  const quoteReq = {
    contractVersion: '1.0',
    mode: 'test',
    currencyHint: 'USD',
    recipient: { name: 'Ada', line1: '2840 Lone Oak Parkway', city: 'Eagan', region: 'MN', postalCode: '55121', country: 'US' },
    shippingServiceCode: 'dropship_lowest_cost',
    items: [
      { orderItemIndex: 0, externalProductCode: 'photo-print', externalOptions: { size: '4x6', printing_material: 'paper', surface: 'lustre' }, quantity: 1 }
    ]
  };
  const cp = mapItemsToConfiguredProducts(quoteReq.items, { includeImages: false });
  assert.deepEqual(cp.configuredProducts[0], {
    productId: 'photo-print',
    selections: { quantity: 1, printing_material: 'paper', size: '4x6', surface: 'lustre' }
  });

  const nowMs = Date.parse('2026-12-23T14:00:00.000Z');
  const q = validateQuoteResponse(
    mapWhccCalculateResponseToV1(
      {
        totalPrice: {
          value: '12.11',
          code: 'USD',
          total: { value: '11.20', code: 'USD' },
          subtotals: {
            product: { value: '1.25', code: 'USD' },
            shipping: { value: '9.95', code: 'USD' },
            salesTax: { value: '0.91', code: 'USD', isExempt: false }
          }
        }
      },
      quoteReq,
      { mode: 'test', nowMs }
    )
  );
  assert.match(q.quoteId, /^whcc-q-[a-f0-9]{16}$/);
  assert.equal(q.itemsTotalMinor, 125);
  assert.equal(q.shippingMinor, 995);
  assert.equal(q.taxMinor, 91);
  assert.equal(q.totalMinor, 1211);
  assert.equal(q.taxIncluded, true);
  assert.equal(q.isEstimate, false);
  assert.equal(q.expiresAt, '2026-12-23T14:15:00.000Z');
});

test('multi-order fanout status roll-up strips http tracking URLs and respects resolvedArtwork', () => {
  const submissionId = crypto.randomUUID();
  const cp = mapItemsToConfiguredProducts(
    [{ orderItemIndex: 0, quantity: 1, externalProductCode: 'photo-print', externalOptions: { size: '4x6' }, artwork: { url: 'https://orig.example/a.jpg' } }],
    { includeImages: true, resolvedArtwork: [{ orderItemIndex: 0, url: 'https://proxy.example/a.jpg' }] }
  );
  assert.equal(cp.configuredProducts[0].images[0].url, 'https://proxy.example/a.jpg');

  const basket = mapBasketPayloadToWhcc({
    req: {
      submissionId,
      shippingServiceCode: 'dropship_lowest_cost',
      recipient: { name: 'Ada', line1: '1 Main', city: 'Eagan', region: 'MN', postalCode: '55121', country: 'US' },
      items: [{ orderItemIndex: 0, quantity: 1 }]
    },
    configuredProductIds: ['CF_abc123']
  });
  assert.equal(basket.reference, submissionId);
  assert.equal(basket.shipping.priority, 'dropship_lowest_cost');

  const orderDetails = new Map([
    ['FO_1', { id: 'FO_1', status: 'order_shipped', shipments: [{ carrier: 'FedEx', trackingNumber: 'T1', trackingUrl: 'http://insecure.example/T1' }] }],
    ['FO_2', { id: 'FO_2', status: 'in_production', shipments: [] }]
  ]);
  const status = validateSubmissionStatusResponse(
    mapWhccSubmissionToStatusResponse(
      {
        id: 'SUB_1',
        reference: submissionId,
        status: 'placed',
        updatedAt: '2026-12-23T14:00:00.123456Z',
        items: [{ configuredProductId: 'CF_abc123', quantity: 1, metadata: { orderItemIndex: '0' } }],
        orders: [{ id: 'FO_1', status: 'order_shipped' }, { id: 'FO_2', status: 'in_production' }]
      },
      { mode: 'test', submissionId, orderDetailsById: orderDetails }
    )
  );
  assert.equal(status.status, 'partially_dispatched');
  assert.equal(status.shipments[0].trackingUrl, undefined);
  assert.equal(status.updatedAt, '2026-12-23T14:00:00.123Z');
  assert.equal(sanitizeTrackingUrl('https://fedex.example/T1'), 'https://fedex.example/T1');
});

test('mapWhccError parses RFC 9457 problem+json, prioritizes auth, and redacts token', () => {
  const token = 'sk_secret_bearer_token';
  assert.equal(mapWhccError(401, { title: 'bad productId' }, { apiKey: token }).code, 'INVALID_API_KEY');
  assert.equal(
    mapWhccError(400, { title: 'Invalid', invalidParams: [{ name: 'productId', reason: 'Unknown product' }] }, { apiKey: token }).code,
    'UNKNOWN_SKU'
  );
  assert.equal(
    mapWhccError(400, { invalidParams: [{ name: 'shipping.address.country', reason: 'Unsupported' }] }, { apiKey: token }).code,
    'INVALID_ADDRESS'
  );
  assert.equal(mapWhccError(400, { detail: 'Insufficient funds' }, { apiKey: token }).code, 'PAYMENT_FAILED');
  assert.equal(
    mapWhccError(400, { detail: 'reproduction issue' }, { apiKey: token, fallbackCode: 'SUBMISSION_REJECTED' }).code,
    'SUBMISSION_REJECTED'
  );
  const redacted = mapWhccError(500, { detail: `leaked ${token}` }, { apiKey: token });
  assert.equal(redacted.message.includes(token), false);
  assert.equal(redacted.message.includes('[REDACTED]'), true);

  const rejected = validateSubmissionResponse(
    mapWhccSubmissionToCreateResponse(
      { id: 'SUB_rej', status: 'failed', error: { code: `BAD\n${token}`, message: `Fail\t${token}` } },
      { mode: 'test', submissionId: crypto.randomUUID(), apiKey: token }
    )
  );
  assert.equal(rejected.rejectionCode.includes(token), false);
  assert.equal(rejected.rejectionMessage.includes(token), false);
  assert.equal(rejected.rejectionMessage.includes('[REDACTED]'), true);
});

test('presets/whcc-us-standard.v1.json conforms to presets/schema.json', () => {
  const schema = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../presets/schema.json'), 'utf8'));
  const preset = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../presets/whcc-us-standard.v1.json'), 'utf8'));
  const allowedTop = new Set(Object.keys(schema.properties));
  for (const key of Object.keys(preset)) assert.ok(allowedTop.has(key), `Unexpected key: ${key}`);
  for (const reqKey of schema.required) assert.ok(Object.prototype.hasOwnProperty.call(preset, reqKey), `Missing: ${reqKey}`);
  assert.equal(preset.contractVersion, schema.properties.contractVersion.const);
  assert.equal(preset.provider, 'whcc');
  assert.ok(preset.mappings.some((m) => m.externalProductCode === 'photo-print'));
  assert.ok(preset.shippingServices.some((s) => s.code === 'dropship_lowest_cost'));
});
