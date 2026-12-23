'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const schema = require('../../src/contract/schema');
const { ValidationError, ModeMismatchError } = require('../../src/contract/errors');

function makeRecipient(overrides = {}) {
  return {
    name: 'Studio Recipient',
    line1: '10 Abbey Street',
    city: 'Dublin',
    postalCode: 'D01 F5P2',
    country: 'IE',
    ...overrides
  };
}

function makeArtwork(overrides = {}) {
  return {
    url: 'https://studio.example/api/print-sales/artwork/tok-123',
    expiresAt: '2026-12-24T12:00:00.000Z',
    sha256: 'a'.repeat(64),
    sizeBytes: 12345,
    mimeType: 'image/jpeg',
    widthPx: 1200,
    heightPx: 1800,
    widthMm: 102,
    heightMm: 152,
    dpi: 300,
    colourSpace: 'srgb',
    ...overrides
  };
}

function makeQuoteRequest(overrides = {}) {
  return {
    contractVersion: schema.CONTRACT_VERSION,
    mode: 'test',
    currencyHint: 'EUR',
    recipient: makeRecipient(),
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
    contractVersion: schema.CONTRACT_VERSION,
    submissionId: crypto.randomUUID(),
    orderId: crypto.randomUUID(),
    mode: 'test',
    snapshotHash: 'a'.repeat(64),
    artworkVersion: 'b'.repeat(64),
    recipient: makeRecipient(),
    shippingServiceCode: 'Standard',
    items: [
      {
        orderItemIndex: 0,
        quantity: 1,
        externalProductCode: 'GLOBAL-PAP-4X6',
        externalOptions: { finish: 'lustre' },
        artwork: makeArtwork()
      }
    ],
    ...overrides
  };
}

test('validateCapabilitiesResponse accepts valid payload and rejects unknown fields', () => {
  const valid = {
    contractVersion: '1.0',
    mode: 'test',
    providerLabel: 'Prodigi',
    connectorVersion: '0.1.0',
    capabilities: {
      quote: true,
      cancel: true,
      statusPoll: true,
      requireSignedArtworkFetch: false,
      maxArtworkBytes: 268435456,
      formats: ['jpeg', 'png'],
      colourSpaces: ['srgb'],
      addressFields: ['name', 'line1', 'city', 'postalCode', 'country']
    },
    webhookEvents: ['submission.accepted', 'shipment.created']
  };
  assert.deepEqual(schema.validateCapabilitiesResponse(valid), valid);

  assert.throws(
    () => schema.validateCapabilitiesResponse({ ...valid, extra: true }),
    (err) => err instanceof ValidationError && /unknown field/i.test(err.message)
  );
  assert.throws(
    () => schema.validateCapabilitiesResponse({
      ...valid,
      capabilities: { ...valid.capabilities, foo: 'bar' }
    }),
    ValidationError
  );
  assert.throws(
    () => schema.validateCapabilitiesResponse({
      ...valid,
      capabilities: { ...valid.capabilities, formats: ['jpeg', 'jpeg'] }
    }),
    ValidationError
  );
});

test('validateQuoteRequest rejects unknown fields, bad contractVersion, duplicate indices, control chars', () => {
  const req = makeQuoteRequest();
  assert.deepEqual(schema.validateQuoteRequest(req), req);

  assert.throws(
    () => schema.validateQuoteRequest({ ...req, unexpected: 1 }),
    ValidationError
  );
  assert.throws(
    () => schema.validateQuoteRequest({ ...req, contractVersion: '2.0' }),
    ValidationError
  );
  assert.throws(
    () => schema.validateQuoteRequest({
      ...req,
      items: [req.items[0], { ...req.items[0] }]
    }),
    (err) => err instanceof ValidationError && /Duplicate orderItemIndex/.test(err.message)
  );
  assert.throws(
    () => schema.validateQuoteRequest({
      ...req,
      recipient: makeRecipient({ name: 'Bad\nName' })
    }),
    (err) => err instanceof ValidationError && /control characters/.test(err.message)
  );
  assert.throws(
    () => schema.validateQuoteRequest({
      ...req,
      recipient: makeRecipient({ country: 'ie' })
    }),
    ValidationError
  );
});

test('validateSubmissionRequest enforces artwork URL rules and strict schema', () => {
  const req = makeSubmissionRequest();
  assert.deepEqual(schema.validateSubmissionRequest(req), req);

  assert.throws(
    () => schema.validateSubmissionRequest({
      ...req,
      items: [{ ...req.items[0], artwork: makeArtwork({ url: 'https://user:pass@studio.example/art.jpg' }) }]
    }),
    (err) => err instanceof ValidationError && /credentials/.test(err.message)
  );
  assert.throws(
    () => schema.validateSubmissionRequest({
      ...req,
      items: [{ ...req.items[0], artwork: makeArtwork({ url: 'ftp://studio.example/art.jpg' }) }]
    }),
    ValidationError
  );
  assert.throws(
    () => schema.validateSubmissionRequest({
      ...req,
      items: [{ ...req.items[0], extra: true }]
    }),
    ValidationError
  );
});

test('validateSubmissionResponse requires rejectionCode and rejectionMessage when rejected', () => {
  const base = {
    contractVersion: '1.0',
    mode: 'test',
    submissionId: crypto.randomUUID(),
    externalOrders: []
  };
  assert.throws(
    () => schema.validateSubmissionResponse({ ...base, status: 'rejected' }),
    ValidationError
  );
  const rejected = schema.validateSubmissionResponse({
    ...base,
    status: 'rejected',
    rejectionCode: 'UNKNOWN_SKU',
    rejectionMessage: 'SKU not found'
  });
  assert.equal(rejected.status, 'rejected');
});

test('validateCancelResponse requires reason when refused', () => {
  const base = {
    contractVersion: '1.0',
    mode: 'test',
    submissionId: crypto.randomUUID(),
    affectedExternalOrders: []
  };
  assert.throws(
    () => schema.validateCancelResponse({ ...base, status: 'refused' }),
    ValidationError
  );
  const refused = schema.validateCancelResponse({
    ...base,
    status: 'refused',
    reason: 'Already in production'
  });
  assert.equal(refused.status, 'refused');
});

test('validateShipment requires https trackingUrl and rejects unknown fields', () => {
  const shipment = {
    externalShipmentId: 'ship-1',
    carrier: 'DHL',
    trackingNumber: '123456',
    trackingUrl: 'https://tracking.example/123456',
    status: 'in_transit',
    items: [{ orderItemIndex: 0, quantity: 1 }]
  };
  assert.deepEqual(schema.validateShipment(shipment), shipment);

  assert.throws(
    () => schema.validateShipment({ ...shipment, trackingUrl: 'http://tracking.example/123456' }),
    ValidationError
  );
  assert.throws(
    () => schema.validateShipment({ ...shipment, foo: 'bar' }),
    ValidationError
  );
});

test('validateIdempotencyKey accepts 16-128 visible ASCII chars and rejects invalid values', () => {
  assert.equal(schema.validateIdempotencyKey('a'.repeat(16)), 'a'.repeat(16));
  assert.equal(schema.validateIdempotencyKey('a'.repeat(128)), 'a'.repeat(128));
  assert.throws(
    () => schema.validateIdempotencyKey('short'),
    (err) => err instanceof ValidationError && err.code === 'INVALID_IDEMPOTENCY_KEY'
  );
  assert.throws(
    () => schema.validateIdempotencyKey('a'.repeat(129)),
    ValidationError
  );
  assert.throws(
    () => schema.validateIdempotencyKey('has space in key!'),
    ValidationError
  );
});

test('assertModeParity enforces matching test/live mode with 422 MODE_MISMATCH', () => {
  assert.equal(schema.assertModeParity('test', 'test'), 'test');
  assert.equal(schema.assertModeParity('live', 'live'), 'live');
  assert.throws(
    () => schema.assertModeParity('live', 'test'),
    (err) => err instanceof ModeMismatchError && err.statusCode === 422 && err.code === 'MODE_MISMATCH'
  );
  assert.throws(
    () => schema.assertModeParity('test', 'live'),
    (err) => err instanceof ModeMismatchError && err.statusCode === 422 && err.code === 'MODE_MISMATCH'
  );
});

test('validateWebhookEvent and validateErrorResponse reject unknown fields', () => {
  const errPayload = { code: 'MODE_MISMATCH', message: 'Wrong mode', mode: 'test' };
  assert.deepEqual(schema.validateErrorResponse(errPayload), errPayload);
  assert.throws(() => schema.validateErrorResponse({ ...errPayload, stack: 'nope' }), ValidationError);

  const event = {
    contractVersion: '1.0',
    eventId: 'evt-1',
    occurredAt: '2026-12-23T12:00:00.000Z',
    mode: 'test',
    connectionId: crypto.randomUUID(),
    submissionId: crypto.randomUUID(),
    type: 'order.updated',
    rawProviderStatus: 'InProgress'
  };
  assert.deepEqual(schema.validateWebhookEvent(event), event);
  assert.throws(() => schema.validateWebhookEvent({ ...event, unexpected: true }), ValidationError);
});
