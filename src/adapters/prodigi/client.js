'use strict';

const { ConnectorError, ConfigurationError } = require('../../contract/errors');
const { MODES } = require('../../contract/schema');

const PRODIGI_BASE_URLS = Object.freeze({
  test: 'https://api.sandbox.prodigi.com/v4.0',
  live: 'https://api.prodigi.com/v4.0'
});

const PRODIGI_ENV_LABELS = Object.freeze({
  test: 'SANDBOX',
  live: 'LIVE'
});

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function getOppositeMode(mode) {
  if (!MODES.includes(mode)) {
    throw new ConfigurationError(`Invalid mode "${mode}" for Prodigi client`);
  }
  return mode === 'test' ? 'live' : 'test';
}

function validateOverrideUrl(overrideUrl, { mode = null, label = 'Prodigi apiBaseUrlOverride' } = {}) {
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
    const oppositeHost = new URL(PRODIGI_BASE_URLS[getOppositeMode(mode)]).hostname.toLowerCase();
    if (hostname === oppositeHost) {
      throw new ConfigurationError(
        `${label} cannot cross-pin mode "${mode}" to opposite Prodigi host "${oppositeHost}"`
      );
    }
  }
  return trimmed.replace(/\/+$/, '');
}

function resolveProdigiBaseUrl(mode, overrideUrl = null) {
  if (!MODES.includes(mode)) {
    throw new ConfigurationError(`Invalid mode "${mode}" for Prodigi client`);
  }
  if (overrideUrl !== null && overrideUrl !== undefined && String(overrideUrl).trim() !== '') {
    return validateOverrideUrl(overrideUrl, { mode });
  }
  return PRODIGI_BASE_URLS[mode];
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
            `Prodigi response exceeded ${maxBytes} bytes`,
            502,
            'PRODIGI_RESPONSE_TOO_LARGE'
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
 * Thin native-`fetch` Prodigi v4 HTTP client.
 * - Pins `mode === 'test'` to `https://api.sandbox.prodigi.com/v4.0`
 * - Pins `mode === 'live'` to `https://api.prodigi.com/v4.0`
 * - Rejects redirects (`redirect: 'manual'`)
 * - Enforces bounded timeout and response size
 * - Never logs or interpolates `apiKey` into errors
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
  if (typeof fetchImpl !== 'function') {
    throw new ConfigurationError('Native fetch implementation is unavailable');
  }

  const boundedTimeoutMs = Math.max(250, Math.min(30_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const boundedMaxBytes = Math.max(1024, Math.min(10 * 1024 * 1024, Number(maxResponseBytes) || DEFAULT_MAX_RESPONSE_BYTES));
  const cleanApiKey = apiKey.trim();

  async function request(method, apiPath, { query = null, body = null } = {}) {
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
      'x-api-key': cleanApiKey
    };
    let encodedBody;
    if (body !== null && body !== undefined) {
      headers['content-type'] = 'application/json';
      encodedBody = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(
        new ConnectorError('Prodigi API request timed out', 504, 'PRODIGI_TIMEOUT')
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
          `Prodigi API returned disallowed redirect (HTTP ${response.status})`,
          502,
          'PRODIGI_REDIRECT_REJECTED'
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
      const message = redactSecret(err?.message || 'Network failure', cleanApiKey);
      throw new ConnectorError(`Prodigi request failed: ${message}`, 502, 'PRODIGI_TRANSPORT_ERROR');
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
            'Prodigi API returned invalid JSON',
            502,
            'PRODIGI_INVALID_RESPONSE'
          );
        }
      }
    }

    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      json,
      text: redactSecret(text, cleanApiKey).slice(0, 500)
    };
  }

  return {
    baseUrl,
    mode,
    listOrders({ top, merchantReference } = {}) {
      return request('GET', '/Orders', {
        query: {
          top,
          merchantReference
        }
      });
    },
    getOrderById(orderId) {
      return request('GET', `/Orders/${encodeURIComponent(orderId)}`);
    },
    createQuote(payload) {
      return request('POST', '/Quotes', { body: payload });
    },
    createOrder(payload) {
      return request('POST', '/Orders', { body: payload });
    },
    cancelOrder(orderId) {
      return request('POST', `/Orders/${encodeURIComponent(orderId)}/actions/cancel`);
    }
  };
}

module.exports = {
  PRODIGI_BASE_URLS,
  PRODIGI_ENV_LABELS,
  LOOPBACK_HOSTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  getOppositeMode,
  validateOverrideUrl,
  resolveProdigiBaseUrl,
  redactSecret,
  createProdigiClient
};
