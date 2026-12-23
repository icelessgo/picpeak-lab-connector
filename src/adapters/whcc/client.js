'use strict';

const { ConnectorError, ConfigurationError } = require('../../contract/errors');
const { MODES } = require('../../contract/schema');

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
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

function getOppositeMode(mode) {
  if (!MODES.includes(mode)) {
    throw new ConfigurationError(`Invalid mode "${mode}" for WHCC client`);
  }
  return mode === 'test' ? 'live' : 'test';
}

function validateWhccOverrideUrl(overrideUrl, { mode = null, label = 'WHCC apiBaseUrlOverride' } = {}) {
  const trimmed = String(overrideUrl).trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConfigurationError(`${label} must be a valid HTTP(S) URL`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new ConfigurationError(`${label} must use http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new ConfigurationError(`${label} must not contain embedded credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigurationError(`${label} must not include query strings or fragments`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(hostname)) {
    throw new ConfigurationError(
      `${label} may only use http:// for loopback hosts (127.0.0.1, localhost, [::1]); use https:// otherwise`
    );
  }
  if (mode !== null && MODES.includes(mode)) {
    const oppositeHost = new URL(WHCC_BASE_URLS[getOppositeMode(mode)]).hostname.toLowerCase();
    if (hostname === oppositeHost) {
      throw new ConfigurationError(
        `${label} cannot cross-pin mode "${mode}" to opposite WHCC host "${oppositeHost}"`
      );
    }
  }
  return trimmed.replace(/\/+$/, '');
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

function redactSecret(text, secret) {
  const safe = String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!secret || typeof secret !== 'string' || secret.length === 0) {
    return safe;
  }
  return safe.split(secret).join('[REDACTED]');
}

async function readResponseWithCap(response, maxBytes) {
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ConnectorError(
            `WHCC response exceeded ${maxBytes} bytes`,
            502,
            'WHCC_RESPONSE_TOO_LARGE'
          );
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

/**
 * Thin native-`fetch` WHCC Fulfillment API (`2026-10`) client.
 * - Pins `mode === 'test'` to `https://apis-stage.whcc.com/api`
 * - Pins `mode === 'live'` to `https://apis.whcc.com/api`
 * - Sends `Authorization: Bearer <sk_...>` and `WHCC-API-Version: 2026-10`
 * - Rejects redirects (`redirect: 'manual'`), enforces bounded timeout covering
 *   both headers and body read, enforces 2 MiB response cap, and redacts secrets.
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
  if (typeof fetchImpl !== 'function') {
    throw new ConfigurationError('Native fetch implementation is unavailable');
  }

  const boundedTimeoutMs = Math.max(250, Math.min(30_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const boundedMaxBytes = Math.max(1024, Math.min(10 * 1024 * 1024, Number(maxResponseBytes) || DEFAULT_MAX_RESPONSE_BYTES));
  const cleanToken = apiKey.trim();

  async function request(method, apiPath, { query = null, body = null, headers: extraHeaders = {} } = {}) {
    const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const url = new URL(`${baseUrl}${normalizedPath}`);
    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${cleanToken}`,
      'whcc-api-version': apiVersion,
      ...extraHeaders
    };
    let encodedBody;
    if (body !== null && body !== undefined) {
      headers['content-type'] = 'application/json';
      encodedBody = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(
        new ConnectorError('WHCC API request timed out', 504, 'WHCC_TIMEOUT')
      );
    }, boundedTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let response;
    let rawBuf;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers,
        body: encodedBody,
        redirect: 'manual',
        signal: controller.signal
      });

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel?.().catch(() => {});
        throw new ConnectorError(
          `WHCC API returned disallowed redirect (HTTP ${response.status})`,
          502,
          'WHCC_REDIRECT_REJECTED'
        );
      }

      rawBuf = await readResponseWithCap(response, boundedMaxBytes);
    } catch (err) {
      if (err instanceof ConnectorError) {
        throw err;
      }
      if (controller.signal.aborted && controller.signal.reason instanceof ConnectorError) {
        throw controller.signal.reason;
      }
      const message = redactSecret(err?.message || 'Network failure', cleanToken);
      throw new ConnectorError(`WHCC request failed: ${message}`, 502, 'WHCC_TRANSPORT_ERROR');
    } finally {
      clearTimeout(timer);
    }

    const text = rawBuf.toString('utf8');
    let json = null;
    if (text.trim().length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        if (response.status >= 200 && response.status < 300) {
          throw new ConnectorError(
            'WHCC API returned invalid JSON',
            502,
            'WHCC_INVALID_RESPONSE'
          );
        }
      }
    }

    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      json,
      text: redactSecret(text, cleanToken).slice(0, 500)
    };
  }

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
