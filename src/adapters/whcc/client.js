'use strict';

const { ConfigurationError } = require('../../contract/errors');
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
 * Official WHCC Fulfillment API (`2026-10`) base URLs (pinned strictly by `LAB_MODE`).
 * Verified against live `GET /api/openapi.json` and `GET /api/v1/fulfillment/account`.
 */
const WHCC_BASE_URLS = Object.freeze({
  test: 'https://apis-stage.whcc.com/api',
  live: 'https://apis.whcc.com/api'
});

const WHCC_ENV_LABELS = Object.freeze({
  test: 'SANDBOX',
  live: 'LIVE'
});

const WHCC_API_VERSION = '2026-10';

function getOppositeMode(mode) {
  return getOppositeModeShared(mode, 'WHCC');
}

function checkWhccCrossPin(_parsed, hostname, mode, label) {
  const oppositeHost = new URL(WHCC_BASE_URLS[getOppositeMode(mode)]).hostname.toLowerCase();
  if (hostname === oppositeHost) {
    throw new ConfigurationError(
      `${label} cannot cross-pin mode "${mode}" to opposite WHCC host "${oppositeHost}"`
    );
  }
}

function validateWhccOverrideUrl(overrideUrl, { mode = null, label = 'WHCC apiBaseUrlOverride' } = {}) {
  return validateOverrideUrlShared(overrideUrl, {
    mode,
    label,
    checkCrossPin: checkWhccCrossPin
  });
}

function resolveWhccBaseUrl(mode, overrideUrl = null) {
  if (!MODES.includes(mode)) {
    throw new ConfigurationError(`Invalid mode "${mode}" for WHCC client`);
  }
  if (overrideUrl !== null && overrideUrl !== undefined && String(overrideUrl).trim() !== '') {
    return validateWhccOverrideUrl(overrideUrl, { mode });
  }
  return WHCC_BASE_URLS[mode];
}

/**
 * Thin native-`fetch` WHCC Fulfillment API (`2026-10`) client backed by `shared/httpClient.js`.
 *
 * @param {{
 *   mode: 'test'|'live',
 *   apiKey: string,
 *   baseUrlOverride?: string|null,
 *   apiVersion?: string,
 *   timeoutMs?: number,
 *   maxResponseBytes?: number,
 *   fetchImpl?: typeof globalThis.fetch
 * }} options
 */
function createWhccClient({
  mode,
  apiKey,
  baseUrlOverride = null,
  apiVersion = WHCC_API_VERSION,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch
}) {
  const baseUrl = resolveWhccBaseUrl(mode, baseUrlOverride);
  if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
    throw new ConfigurationError('WHCC API key is required', 'MISSING_API_KEY');
  }

  const cleanToken = apiKey.trim();
  const { request } = createJsonHttpClient({
    providerLabel: 'WHCC',
    errorPrefix: 'WHCC',
    baseUrl,
    defaultHeaders: {
      authorization: `Bearer ${cleanToken}`,
      'whcc-api-version': apiVersion
    },
    secretToRedact: cleanToken,
    timeoutMs,
    maxResponseBytes,
    fetchImpl
  });

  return {
    baseUrl,
    mode,
    apiVersion,
    getAccount() {
      return request('GET', '/v1/fulfillment/account');
    },
    getProduct(ref) {
      return request('GET', `/v1/catalog/products/${encodeURIComponent(ref)}`);
    },
    createConfiguredProducts(payload) {
      return request('POST', '/v1/commerce/configured-products', { body: payload });
    },
    getConfiguredProducts(ids) {
      return request('GET', '/v1/commerce/configured-products', {
        query: { ids: Array.isArray(ids) ? ids.join(',') : ids }
      });
    },
    calculateSubmission(payload, { idempotencyKey } = {}) {
      const headers = idempotencyKey ? { 'idempotency-key': idempotencyKey } : {};
      return request('POST', '/v1/commerce/submissions/calculate', { body: payload, headers });
    },
    createSubmission(payload, { idempotencyKey } = {}) {
      const headers = idempotencyKey ? { 'idempotency-key': idempotencyKey } : {};
      return request('POST', '/v1/commerce/submissions', { body: payload, headers });
    },
    listSubmissions({ reference, status, limit } = {}) {
      return request('GET', '/v1/commerce/submissions', {
        query: { reference, status, limit }
      });
    },
    getSubmissionById(submissionId) {
      return request('GET', `/v1/commerce/submissions/${encodeURIComponent(submissionId)}`);
    },
    getOrderById(orderId) {
      return request('GET', `/v1/fulfillment/orders/${encodeURIComponent(orderId)}`);
    },
    mintCancelAction(orderId) {
      return request('POST', `/v1/fulfillment/orders/${encodeURIComponent(orderId)}/cancel-actions`);
    },
    cancelOrder(orderId, cancelToken) {
      return request('POST', `/v1/fulfillment/orders/${encodeURIComponent(orderId)}/cancellation`, {
        body: { cancelToken }
      });
    }
  };
}

module.exports = {
  WHCC_BASE_URLS,
  WHCC_ENV_LABELS,
  WHCC_API_VERSION,
  LOOPBACK_HOSTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  getOppositeMode,
  validateWhccOverrideUrl,
  resolveWhccBaseUrl,
  redactSecret,
  createWhccClient
};
