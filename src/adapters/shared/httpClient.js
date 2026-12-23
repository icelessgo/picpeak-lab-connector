'use strict';

const { ConnectorError, ConfigurationError } = require('../../contract/errors');
const { MODES } = require('../../contract/schema');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB

function getOppositeMode(mode, label = 'lab') {
  if (!MODES.includes(mode)) {
    throw new ConfigurationError(`Invalid mode "${mode}" for ${label} client`);
  }
  return mode === 'test' ? 'live' : 'test';
}

function redactSecret(text, secret) {
  const safe = String(text || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!secret || typeof secret !== 'string' || secret.length === 0) {
    return safe;
  }
  return safe.split(secret).join('[REDACTED]');
}

/**
 * Validates an `apiBaseUrlOverride` used for local mock-lab testing:
 * - HTTP(S) only
 * - No embedded credentials, query strings, or fragments
 * - `http://` restricted to loopback hosts (`127.0.0.1`, `localhost`, `[::1]`)
 * - Optional provider-specific `checkCrossPin(parsed, hostname, mode, label)` hook
 *
 * @param {string} overrideUrl
 * @param {{
 *   mode?: string|null,
 *   label?: string,
 *   checkCrossPin?: (parsed: URL, hostname: string, mode: string, label: string) => void
 * }} [options]
 */
function validateOverrideUrl(overrideUrl, { mode = null, label = 'apiBaseUrlOverride', checkCrossPin = null } = {}) {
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
  if (typeof checkCrossPin === 'function' && mode !== null && MODES.includes(mode)) {
    checkCrossPin(parsed, hostname, mode, label);
  }
  return trimmed.replace(/\/+$/, '');
}

async function readResponseWithCap(response, maxBytes, { label = 'Lab', errorCode = 'LAB_RESPONSE_TOO_LARGE' } = {}) {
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
            `${label} response exceeded ${maxBytes} bytes`,
            502,
            errorCode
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
 * Shared hardened native-`fetch` JSON HTTP client used by lab adapters.
 * Enforces:
 * - Zero redirects (`redirect: 'manual'`, cancelling 3xx response bodies)
 * - Bounded timeout active across both `fetchImpl` headers and streaming body read
 * - Streaming byte cap (default 2 MiB)
 * - Secret redaction on transport errors and response text *before* slicing to 500 chars
 * - Strict JSON parsing on 2xx responses
 *
 * @param {{
 *   providerLabel: string,
 *   errorPrefix: string,
 *   baseUrl: string,
 *   defaultHeaders?: Record<string, string>,
 *   secretToRedact?: string,
 *   timeoutMs?: number,
 *   maxResponseBytes?: number,
 *   fetchImpl?: typeof globalThis.fetch
 * }} options
 */
function createJsonHttpClient({
  providerLabel,
  errorPrefix,
  baseUrl,
  defaultHeaders = {},
  secretToRedact = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch
}) {
  if (typeof fetchImpl !== 'function') {
    throw new ConfigurationError('Native fetch implementation is unavailable');
  }

  const boundedTimeoutMs = Math.max(250, Math.min(30_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  const boundedMaxBytes = Math.max(1024, Math.min(10 * 1024 * 1024, Number(maxResponseBytes) || DEFAULT_MAX_RESPONSE_BYTES));
  const normalizedBaseUrl = String(baseUrl).replace(/\/+$/, '');

  async function request(method, apiPath, { query = null, body = null, headers: extraHeaders = {} } = {}) {
    const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const url = new URL(`${normalizedBaseUrl}${normalizedPath}`);
    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers = {
      accept: 'application/json',
      ...defaultHeaders,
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
        new ConnectorError(`${providerLabel} API request timed out`, 504, `${errorPrefix}_TIMEOUT`)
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
          `${providerLabel} API returned disallowed redirect (HTTP ${response.status})`,
          502,
          `${errorPrefix}_REDIRECT_REJECTED`
        );
      }

      rawBuf = await readResponseWithCap(response, boundedMaxBytes, {
        label: providerLabel,
        errorCode: `${errorPrefix}_RESPONSE_TOO_LARGE`
      });
    } catch (err) {
      if (err instanceof ConnectorError) {
        throw err;
      }
      if (controller.signal.aborted && controller.signal.reason instanceof ConnectorError) {
        throw controller.signal.reason;
      }
      const message = redactSecret(err?.message || 'Network failure', secretToRedact);
      throw new ConnectorError(
        `${providerLabel} request failed: ${message}`,
        502,
        `${errorPrefix}_TRANSPORT_ERROR`
      );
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
            `${providerLabel} API returned invalid JSON`,
            502,
            `${errorPrefix}_INVALID_RESPONSE`
          );
        }
      }
    }

    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      json,
      text: redactSecret(text, secretToRedact).slice(0, 500)
    };
  }

  return { request };
}

module.exports = {
  LOOPBACK_HOSTS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  getOppositeMode,
  redactSecret,
  validateOverrideUrl,
  readResponseWithCap,
  createJsonHttpClient
};
