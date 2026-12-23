'use strict';

const crypto = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { ConnectorError, ConfigurationError } = require('../contract/errors');
const { signConnectorPayload } = require('../contract/hmac');
const { redactSecret } = require('../adapters/shared/httpClient');

const DEFAULT_MAX_GRANTS = 1000;
const DEFAULT_GRANT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const GRANT_ID_RE = /^[A-Za-z0-9_-]{24,64}$/;

/**
 * Bounded in-memory store for ephemeral proxy artwork grants.
 * Stores metadata only (zero artwork bytes, zero disk writes).
 */
class ArtworkProxyGrantStore {
  /**
   * @param {{ maxEntries?: number, now?: () => number }} [options]
   */
  constructor(options = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_GRANTS;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new ConfigurationError('ArtworkProxyGrantStore maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
    this.now = options.now || (() => Date.now());
    /** @type {Map<string, Object>} */
    this.grants = new Map();
  }

  get size() {
    return this.grants.size;
  }

  issue({ tenantId, sourceUrl, expiresAtMs, sha256, sizeBytes, mimeType }) {
    const grantId = crypto.randomBytes(24).toString('base64url');
    const boundedExpiry = Number.isFinite(expiresAtMs)
      ? Math.min(expiresAtMs, this.now() + DEFAULT_GRANT_TTL_MS)
      : this.now() + DEFAULT_GRANT_TTL_MS;

    const record = Object.freeze({
      grantId,
      tenantId,
      sourceUrl,
      expiresAtMs: boundedExpiry,
      sha256,
      sizeBytes,
      mimeType
    });

    this.grants.set(grantId, record);
    while (this.grants.size > this.maxEntries) {
      const oldestKey = this.grants.keys().next().value;
      this.grants.delete(oldestKey);
    }
    return record;
  }

  resolve(grantId) {
    if (typeof grantId !== 'string' || !GRANT_ID_RE.test(grantId)) {
      return { status: 'not_found', grant: null };
    }
    const record = this.grants.get(grantId);
    if (!record) {
      return { status: 'not_found', grant: null };
    }
    if (record.expiresAtMs <= this.now()) {
      this.grants.delete(grantId);
      return { status: 'expired', grant: null };
    }
    return { status: 'ok', grant: record };
  }

  clear() {
    this.grants.clear();
  }
}

/**
 * Resolves artwork URLs for a validated `SubmissionRequest` according to `tenantConfig.artworkMode`.
 * - `direct`: passthrough PicPeak capability URLs (zero bytes transit the connector).
 * - `proxy`: issues ephemeral token-gated `/artwork-proxy/:grantId` URLs under `publicBaseUrl`.
 *
 * @param {{
 *   tenantConfig: import('../tenants/types').TenantConfig,
 *   submissionReq: Object,
 *   grantStore?: ArtworkProxyGrantStore,
 *   now?: () => number
 * }} params
 */
function resolveArtworkForSubmission({ tenantConfig, submissionReq, grantStore, now = () => Date.now() }) {
  if (!submissionReq || !Array.isArray(submissionReq.items)) {
    return [];
  }

  if (tenantConfig.artworkMode !== 'proxy') {
    return submissionReq.items.map((item) => ({
      orderItemIndex: item.orderItemIndex,
      url: item.artwork.url
    }));
  }

  if (!tenantConfig.publicBaseUrl) {
    throw new ConfigurationError(
      'ARTWORK_MODE=proxy requires PUBLIC_BASE_URL to generate ephemeral artwork proxy URLs'
    );
  }
  if (!grantStore) {
    throw new ConfigurationError('ArtworkProxyGrantStore is required when ARTWORK_MODE=proxy');
  }

  const nowMs = now();
  const resolved = [];
  for (const item of submissionReq.items) {
    const expiresAtMs = Date.parse(item.artwork.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      throw new ConnectorError(
        `Artwork URL for item ${item.orderItemIndex} has expired`,
        422,
        'ARTWORK_URL_EXPIRED'
      );
    }
    const grant = grantStore.issue({
      tenantId: tenantConfig.tenantId,
      sourceUrl: item.artwork.url,
      expiresAtMs,
      sha256: item.artwork.sha256,
      sizeBytes: item.artwork.sizeBytes,
      mimeType: item.artwork.mimeType
    });
    resolved.push({
      orderItemIndex: item.orderItemIndex,
      url: `${tenantConfig.publicBaseUrl}/artwork-proxy/${grant.grantId}`
    });
  }
  return resolved;
}

/**
 * Opens a zero-disk streaming fetch from PicPeak's artwork endpoint, signing
 * `${method} ${pathname}` with `X-PicPeak-Lab-Signature` (`webhookSecret`),
 * verifying `Content-Length`, and hashing bytes via SHA-256 on the fly as they
 * pass through a `Transform` stream.
 *
 * @param {{
 *   sourceUrl: string,
 *   expectedSha256: string,
 *   expectedSizeBytes: number,
 *   webhookSecret?: string,
 *   outboundSecret?: string,
 *   signed?: boolean,
 *   method?: 'GET'|'HEAD',
 *   timeoutMs?: number,
 *   fetchImpl?: typeof globalThis.fetch
 * }} params
 */
async function openVerifiedArtworkStream({
  sourceUrl,
  expectedSha256,
  expectedSizeBytes,
  webhookSecret,
  outboundSecret,
  signed = true,
  method = 'GET',
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  fetchImpl = globalThis.fetch
}) {
  const signingSecret = webhookSecret || outboundSecret;
  const headers = {
    accept: '*/*'
  };
  if (signed) {
    const normalizedMethod = String(method || 'GET').toUpperCase();
    const requestPath = new URL(sourceUrl).pathname;
    headers['x-picpeak-lab-signature'] = signConnectorPayload(`${normalizedMethod} ${requestPath}`, signingSecret);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new ConnectorError('Artwork fetch from PicPeak timed out', 504, 'ARTWORK_TIMEOUT'));
  }, Math.max(250, Math.min(60_000, Number(timeoutMs) || DEFAULT_FETCH_TIMEOUT_MS)));
  if (typeof timer.unref === 'function') timer.unref();

  let response;
  try {
    response = await fetchImpl(sourceUrl, {
      method,
      headers,
      redirect: 'manual',
      signal: controller.signal
    });
  } catch (err) {
    clearTimeout(timer);
    if (controller.signal.aborted && controller.signal.reason instanceof ConnectorError) {
      throw controller.signal.reason;
    }
    const safeMsg = redactSecret(err?.message || 'Network failure', outboundSecret);
    throw new ConnectorError(`Artwork fetch failed: ${safeMsg}`, 502, 'ARTWORK_UNREACHABLE');
  }

  if (response.status >= 300 && response.status < 400) {
    clearTimeout(timer);
    await response.body?.cancel?.().catch(() => {});
    throw new ConnectorError(
      `Artwork fetch received disallowed redirect (HTTP ${response.status})`,
      502,
      'ARTWORK_UNREACHABLE'
    );
  }

  if (response.status === 403 || response.status === 404 || response.status === 410) {
    clearTimeout(timer);
    await response.body?.cancel?.().catch(() => {});
    throw new ConnectorError(
      `Artwork URL expired or denied (HTTP ${response.status})`,
      410,
      'ARTWORK_URL_EXPIRED'
    );
  }

  if (response.status !== 200) {
    clearTimeout(timer);
    await response.body?.cancel?.().catch(() => {});
    throw new ConnectorError(
      `Artwork fetch returned unexpected HTTP ${response.status}`,
      502,
      'ARTWORK_UNREACHABLE'
    );
  }

  const contentLengthRaw = response.headers.get('content-length');
  if (contentLengthRaw !== null) {
    const contentLength = Number(contentLengthRaw);
    if (!Number.isSafeInteger(contentLength) || contentLength !== expectedSizeBytes) {
      clearTimeout(timer);
      await response.body?.cancel?.().catch(() => {});
      throw new ConnectorError(
        'Artwork Content-Length does not match declared sizeBytes',
        422,
        'ARTWORK_HASH_MISMATCH'
      );
    }
  }

  const contentType = response.headers.get('content-type') || 'application/octet-stream';

  if (method === 'HEAD') {
    clearTimeout(timer);
    await response.body?.cancel?.().catch(() => {});
    return {
      contentType,
      contentLength: expectedSizeBytes,
      sha256: expectedSha256,
      stream: null
    };
  }

  if (!response.body) {
    clearTimeout(timer);
    throw new ConnectorError('Artwork response body was empty', 502, 'ARTWORK_UNREACHABLE');
  }

  const hash = crypto.createHash('sha256');
  let bytesSeen = 0;
  let streamCompleted = false;
  // Hold back the final chunk until flush() verifies total size and SHA-256 so the
  // client never receives a complete Content-Length response for corrupted bytes.
  let pendingChunk = null;

  const verifier = new Transform({
    transform(chunk, _encoding, callback) {
      bytesSeen += chunk.length;
      if (bytesSeen > expectedSizeBytes) {
        clearTimeout(timer);
        pendingChunk = null;
        callback(
          new ConnectorError(
            'Artwork stream exceeded declared sizeBytes',
            422,
            'ARTWORK_HASH_MISMATCH'
          )
        );
        return;
      }
      hash.update(chunk);
      const toPush = pendingChunk;
      pendingChunk = chunk;
      callback(null, toPush || undefined);
    },
    flush(callback) {
      clearTimeout(timer);
      const actualSha256 = hash.digest('hex');
      if (bytesSeen !== expectedSizeBytes || actualSha256 !== expectedSha256) {
        pendingChunk = null;
        callback(
          new ConnectorError(
            'Artwork stream did not match declared sizeBytes or sha256',
            422,
            'ARTWORK_HASH_MISMATCH'
          )
        );
        return;
      }
      const finalChunk = pendingChunk;
      pendingChunk = null;
      streamCompleted = true;
      if (finalChunk !== null) {
        this.push(finalChunk);
      }
      callback();
    }
  });

  const sourceStream = Readable.fromWeb(response.body);
  sourceStream.on('error', (err) => {
    clearTimeout(timer);
    const wrapped = controller.signal.aborted && controller.signal.reason instanceof ConnectorError
      ? controller.signal.reason
      : new ConnectorError(
          `Artwork stream failed: ${redactSecret(err?.message || 'stream error', outboundSecret)}`,
          502,
          'ARTWORK_UNREACHABLE'
        );
    verifier.destroy(wrapped);
  });
  verifier.on('close', () => {
    clearTimeout(timer);
    if (!streamCompleted) {
      controller.abort();
    }
    sourceStream.destroy();
  });

  sourceStream.pipe(verifier);

  return {
    contentType,
    contentLength: expectedSizeBytes,
    sha256: expectedSha256,
    stream: verifier
  };
}

module.exports = {
  DEFAULT_MAX_GRANTS,
  DEFAULT_GRANT_TTL_MS,
  DEFAULT_FETCH_TIMEOUT_MS,
  GRANT_ID_RE,
  ArtworkProxyGrantStore,
  resolveArtworkForSubmission,
  openVerifiedArtworkStream
};
