'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { signConnectorPayload, verifyConnectorSignature } = require('../../src/contract/hmac');

test('signConnectorPayload and verifyConnectorSignature enforce secret separation and +/-300s window', () => {
  const outboundSecret = 'outbound-secret-alpha-123456';
  const webhookSecret = 'webhook-secret-beta-654321';
  const rawBody = JSON.stringify({ hello: 'world' });
  const now = 1760000000;

  const sig = signConnectorPayload(rawBody, outboundSecret, now);
  assert.match(sig, /^t=1760000000,v1=[a-f0-9]{64}$/);

  // Exact timestamp and +/-300s boundaries succeed.
  assert.deepEqual(
    verifyConnectorSignature({ rawBody, signatureHeader: sig, secret: outboundSecret, nowSeconds: now }),
    { valid: true, timestamp: now }
  );
  assert.deepEqual(
    verifyConnectorSignature({ rawBody, signatureHeader: sig, secret: outboundSecret, nowSeconds: now + 300 }),
    { valid: true, timestamp: now }
  );
  assert.deepEqual(
    verifyConnectorSignature({ rawBody, signatureHeader: sig, secret: outboundSecret, nowSeconds: now - 300 }),
    { valid: true, timestamp: now }
  );

  // Buffer rawBody matches string rawBody.
  assert.deepEqual(
    verifyConnectorSignature({
      rawBody: Buffer.from(rawBody, 'utf8'),
      signatureHeader: sig,
      secret: outboundSecret,
      nowSeconds: now
    }),
    { valid: true, timestamp: now }
  );

  // Outside tolerance rejected (replay & future skew).
  assert.deepEqual(
    verifyConnectorSignature({ rawBody, signatureHeader: sig, secret: outboundSecret, nowSeconds: now + 301 }),
    { valid: false, reason: 'timestamp_out_of_range', timestamp: now }
  );
  assert.deepEqual(
    verifyConnectorSignature({ rawBody, signatureHeader: sig, secret: outboundSecret, nowSeconds: now - 301 }),
    { valid: false, reason: 'timestamp_out_of_range', timestamp: now }
  );

  // Secret separation enforced.
  assert.deepEqual(
    verifyConnectorSignature({ rawBody, signatureHeader: sig, secret: webhookSecret, nowSeconds: now }),
    { valid: false, reason: 'signature_mismatch', timestamp: now }
  );

  // Tampered body rejected.
  assert.deepEqual(
    verifyConnectorSignature({ rawBody: `${rawBody} `, signatureHeader: sig, secret: outboundSecret, nowSeconds: now }),
    { valid: false, reason: 'signature_mismatch', timestamp: now }
  );
});

test('verifyConnectorSignature rejects malformed headers and invalid inputs cleanly', () => {
  const secret = 'outbound-secret-alpha-123456';
  const now = 1760000000;
  const sig = signConnectorPayload('body', secret, now);

  assert.deepEqual(
    verifyConnectorSignature({ rawBody: 'body', signatureHeader: '', secret, nowSeconds: now }),
    { valid: false, reason: 'missing_signature' }
  );
  assert.deepEqual(
    verifyConnectorSignature({ rawBody: 'body', signatureHeader: sig, secret: '', nowSeconds: now }),
    { valid: false, reason: 'missing_secret' }
  );
  assert.deepEqual(
    verifyConnectorSignature({ rawBody: 'body', signatureHeader: `${sig},v1=${'0'.repeat(64)}`, secret, nowSeconds: now }),
    { valid: false, reason: 'malformed_signature' }
  );
  assert.deepEqual(
    verifyConnectorSignature({ rawBody: 'body', signatureHeader: 't=abc,v1=xyz', secret, nowSeconds: now }),
    { valid: false, reason: 'malformed_signature' }
  );
  for (const badNow of [NaN, 0, -5, 1760000000.5]) {
    assert.deepEqual(
      verifyConnectorSignature({ rawBody: 'body', signatureHeader: sig, secret, nowSeconds: badNow }),
      { valid: false, reason: 'invalid_now' }
    );
  }
  assert.deepEqual(
    verifyConnectorSignature({ rawBody: 'body', signatureHeader: sig, secret, nowSeconds: now, toleranceSeconds: -1 }),
    { valid: false, reason: 'invalid_tolerance' }
  );
});
