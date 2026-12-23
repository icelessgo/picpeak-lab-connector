'use strict';

const crypto = require('node:crypto');
const { ConnectorError, ConfigurationError } = require('../../contract/errors');

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'
]);
const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'
]);

const DEFAULT_QUOTE_TTL_MS = 15 * 60 * 1000;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function getCurrencyMinorDigits(currency) {
  const code = String(currency || '').toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

/**
 * Exact BigInt major-unit decimal string -> integer minor units (half-up rounding).
 * Rejects negative numbers, malformed strings, and values exceeding `Number.MAX_SAFE_INTEGER`.
 */
function majorToMinorUnits(amount, currency = 'USD', { providerLabel = 'provider', errorCode = 'INVALID_RESPONSE' } = {}) {
  const raw = typeof amount === 'number' && Number.isFinite(amount)
    ? String(amount)
    : typeof amount === 'string'
      ? amount.trim()
      : '';
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new ConnectorError(
      `Invalid monetary amount from ${providerLabel}: "${String(amount)}"`,
      502,
      errorCode
    );
  }
  const digits = getCurrencyMinorDigits(currency);
  const [intPart, fracPart = ''] = raw.split('.');
  const scale = 10n ** BigInt(digits);
  let minorBigInt = BigInt(intPart) * scale;

  if (digits > 0) {
    const padded = fracPart.padEnd(digits + 1, '0');
    const kept = BigInt(padded.slice(0, digits));
    const roundDigit = Number(padded[digits]);
    minorBigInt += roundDigit >= 5 ? kept + 1n : kept;
  } else if (fracPart.length > 0 && Number(fracPart[0]) >= 5) {
    minorBigInt += 1n;
  }

  if (minorBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ConnectorError('Monetary amount exceeds safe integer range', 502, errorCode);
  }
  return Number(minorBigInt);
}

/**
 * Fits PicPeak's Idempotency-Key within a provider's max length.
 * Always hashes keys that already begin with `prefix` so literal keys can never
 * collide with hashed ones.
 */
function normalizeIdempotencyKey(idempotencyKey, { prefix, maxLength = 100 } = {}) {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new ConfigurationError('normalizeIdempotencyKey requires a non-empty string prefix');
  }
  if (idempotencyKey.length <= maxLength && !idempotencyKey.startsWith(prefix)) {
    return idempotencyKey;
  }
  return `${prefix}${sha256Hex(idempotencyKey).slice(0, 64)}`;
}

function normalizeIsoTimestamp(value, fallbackIso) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return fallbackIso;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return fallbackIso;
  }
  return new Date(parsed).toISOString();
}

/**
 * Strictly allows `https://` tracking URLs (<= 512 chars, no control chars, no embedded credentials).
 */
function sanitizeTrackingUrl(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return undefined;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  return trimmed;
}

module.exports = {
  ZERO_DECIMAL_CURRENCIES,
  THREE_DECIMAL_CURRENCIES,
  DEFAULT_QUOTE_TTL_MS,
  sha256Hex,
  getCurrencyMinorDigits,
  majorToMinorUnits,
  normalizeIdempotencyKey,
  normalizeIsoTimestamp,
  sanitizeTrackingUrl
};
