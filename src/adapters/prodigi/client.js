'use strict';

const { ConfigurationError, ModeMismatchError, UnauthorizedError } = require('../../contract/errors');
const { MODES } = require('../../contract/schema');
const {
  LOOPBACK_HOSTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  getOppositeMode: getOppositeModeShared,
  redactSecret,
  validateOverrideUrl: validateOverrideUrlShared,
  createJsonHttpClient
} = require('../shared/httpClient');

/**
 * Official Prodigi API v5 base URL.
 * Both sandbox and live environments share `https://api.prodigi.com/v5`; the
 * API key prefix (`sandbox_` vs `live_`) strictly selects the environment.
 * Verified live against `https://api.prodigi.com/v5`.
 */
const PRODIGI_V5_BASE_URL = 'https://api.prodigi.com/v5';
const PRODIGI_BASE_URLS = Object.freeze({
  test: PRODIGI_V5_BASE_URL,
  live: PRODIGI_V5_BASE_URL
});

const PRODIGI_KEY_PREFIXES = Object.freeze({
  test: 'sandbox_',
  live: 'live_'
});

const PRODIGI_ENV_LABELS = Object.freeze({
  test: 'SANDBOX',
  live: 'LIVE'
});

function getOppositeMode(mode) {
  return getOppositeModeShared(mode, 'Prodigi');
}

/**
 * Validates that a Prodigi v5 API key carries the required `sandbox_` or `live_` prefix
 * matching `mode`. Throws `ModeMismatchError` immediately on swapped keys without
 * needing a network round-trip.
 */
function assertProdigiV5KeyPrefix(mode, apiKey) {
  if (!MODES.includes(mode)) {
    throw new ConfigurationError(`Invalid mode "${mode}" for Prodigi client`);
  }
  const clean = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!clean) {
    throw new ConfigurationError('Prodigi API key is required', 'MISSING_API_KEY');
  }
  const expectedPrefix = PRODIGI_KEY_PREFIXES[mode];
  const oppositeMode = getOppositeMode(mode);
  const oppositePrefix = PRODIGI_KEY_PREFIXES[oppositeMode];

  if (clean.startsWith(oppositePrefix)) {
    throw new ModeMismatchError(
      `FATAL: LAB_MODE=${mode} was configured, but PRODIGI_API_KEY carries the Prodigi ${PRODIGI_ENV_LABELS[oppositeMode]} prefix ("${oppositePrefix}"). Refusing to start.`,
      { expectedMode: mode, authenticatedMode: oppositeMode }
    );
  }
  if (!clean.startsWith(expectedPrefix)) {
    throw new UnauthorizedError(
      `Invalid PRODIGI_API_KEY for Prodigi v5 LAB_MODE=${mode}: key must begin with "${expectedPrefix}"`,
      'INVALID_API_KEY'
    );
  }
  return clean;
}

function checkProdigiCrossPin(parsed, hostname, mode, label) {
  const oppositeV4Sandbox = 'api.sandbox.prodigi.com';
  const oppositeV4Live = 'api.prodigi.com';
  if (mode === 'test' && hostname === oppositeV4Live && parsed.pathname.startsWith('/v4')) {
    throw new ConfigurationError(
      `${label} cannot cross-pin mode "${mode}" to opposite Prodigi host "${oppositeV4Live}"`
    );
  }
  if (mode === 'live' && hostname === oppositeV4Sandbox) {
    throw new ConfigurationError(
      `${label} cannot cross-pin mode "${mode}" to opposite Prodigi host "${oppositeV4Sandbox}"`
    );
  }
}

function validateOverrideUrl(overrideUrl, { mode = null, label = 'Prodigi apiBaseUrlOverride' } = {}) {
  return validateOverrideUrlShared(overrideUrl, {
    mode,
    label,
    checkCrossPin: checkProdigiCrossPin
  });
}

function resolveProdigiBaseUrl(mode, overrideUrl = null) {
  if (!MODES.includes(mode)) {
    throw new ConfigurationError(`Invalid mode "${mode}" for Prodigi client`);
  }
  if (overrideUrl !== null && overrideUrl !== undefined && String(overrideUrl).trim() !== '') {
    return validateOverrideUrl(overrideUrl, { mode });
  }
  return PRODIGI_V5_BASE_URL;
}

/**
 * Thin native-`fetch` Prodigi v5 HTTP client backed by `shared/httpClient.js`.
 *
 * @param {{
 *   mode: 'test'|'live',
 *   apiKey: string,
 *   baseUrlOverride?: string|null,
 *   timeoutMs?: number,
 *   maxResponseBytes?: number,
 *   fetchImpl?: typeof globalThis.fetch
 * }} options
 */
function createProdigiClient({
  mode,
  apiKey,
  baseUrlOverride = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch
}) {
  const baseUrl = resolveProdigiBaseUrl(mode, baseUrlOverride);
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    throw new ConfigurationError('Prodigi API key is required', 'MISSING_API_KEY');
  }

  const cleanApiKey = apiKey.trim();
  const { request } = createJsonHttpClient({
    providerLabel: 'Prodigi',
    errorPrefix: 'PRODIGI',
    baseUrl,
    defaultHeaders: { 'x-api-key': cleanApiKey },
    secretToRedact: cleanApiKey,
    timeoutMs,
    maxResponseBytes,
    fetchImpl
  });

  return {
    baseUrl,
    mode,
    listOrders({ limit, merchantReference, status } = {}) {
      return request('GET', '/orders', {
        query: {
          limit,
          merchantReference,
          status
        }
      });
    },
    getOrderById(orderId) {
      return request('GET', `/orders/${encodeURIComponent(orderId)}`);
    },
    createOrderQuote(payload) {
      return request('POST', '/quotes/order', { body: payload });
    },
    createOrder(payload, { idempotencyKey } = {}) {
      const headers = idempotencyKey ? { 'idempotency-key': idempotencyKey } : {};
      return request('POST', '/orders', { body: payload, headers });
    },
    cancelOrder(orderId) {
      return request('POST', `/orders/${encodeURIComponent(orderId)}:cancel`, { body: {} });
    }
  };
}

module.exports = {
  PRODIGI_V5_BASE_URL,
  PRODIGI_BASE_URLS,
  PRODIGI_KEY_PREFIXES,
  PRODIGI_ENV_LABELS,
  LOOPBACK_HOSTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  getOppositeMode,
  assertProdigiV5KeyPrefix,
  validateOverrideUrl,
  resolveProdigiBaseUrl,
  redactSecret,
  createProdigiClient
};
