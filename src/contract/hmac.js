'use strict';

const crypto = require('node:crypto');
const { ValidationError } = require('./errors');
const { DEFAULT_SIGNATURE_TOLERANCE_SECONDS, SHA256_RE } = require('./schema');

/**
 * Constant-time string comparison for HMAC signatures and tokens.
 */
function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

function normaliseRawBody(rawBody) {
  if (rawBody === undefined || rawBody === null) return '';
  if (Buffer.isBuffer(rawBody)) return rawBody.toString('utf8');
  if (typeof rawBody === 'string') return rawBody;
  throw new ValidationError('rawBody must be a Buffer or string');
}

/**
 * Signs a raw request or webhook body using timestamped HMAC-SHA256:
 * `t=<unix-seconds>,v1=<hex>` over `${t}.${rawBody}`.
 */
function signConnectorPayload(rawBody, secret, timestampSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new ValidationError('Signing secret must be a non-empty string');
  }
  if (!Number.isSafeInteger(timestampSeconds) || timestampSeconds <= 0) {
    throw new ValidationError('timestampSeconds must be a positive integer');
  }
  const body = normaliseRawBody(rawBody);
  const digest = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSeconds}.${body}`, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

/**
 * Verifies a timestamped `X-PicPeak-Lab-Signature` header (`t=<unix>,v1=<hex>`)
 * using constant-time comparison and a configurable replay tolerance window.
 */
function verifyConnectorSignature({
  rawBody,
  signatureHeader,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = DEFAULT_SIGNATURE_TOLERANCE_SECONDS
}) {
  if (typeof secret !== 'string' || secret.length === 0) {
    return { valid: false, reason: 'missing_secret' };
  }
  if (typeof signatureHeader !== 'string' || signatureHeader.trim().length === 0) {
    return { valid: false, reason: 'missing_signature' };
  }
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds <= 0) {
    return { valid: false, reason: 'invalid_now' };
  }
  if (!Number.isSafeInteger(toleranceSeconds) || toleranceSeconds < 0) {
    return { valid: false, reason: 'invalid_tolerance' };
  }
  const parts = signatureHeader.split(',').map((part) => part.trim()).filter(Boolean);
  const parsed = {};
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { valid: false, reason: 'malformed_signature' };
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (!['t', 'v1'].includes(key) || Object.prototype.hasOwnProperty.call(parsed, key)) {
      return { valid: false, reason: 'malformed_signature' };
    }
    parsed[key] = val;
  }
  if (!parsed.t || !parsed.v1 || !/^\d{1,12}$/.test(parsed.t) || !SHA256_RE.test(parsed.v1)) {
    return { valid: false, reason: 'malformed_signature' };
  }
  const timestamp = Number(parsed.t);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    return { valid: false, reason: 'malformed_signature' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'timestamp_out_of_range', timestamp };
  }
  let body;
  try {
    body = normaliseRawBody(rawBody);
  } catch {
    return { valid: false, reason: 'invalid_body', timestamp };
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');
  if (!timingSafeEqualStr(parsed.v1, expected)) {
    return { valid: false, reason: 'signature_mismatch', timestamp };
  }
  return { valid: true, timestamp };
}

module.exports = {
  timingSafeEqualStr,
  signConnectorPayload,
  verifyConnectorSignature
};
