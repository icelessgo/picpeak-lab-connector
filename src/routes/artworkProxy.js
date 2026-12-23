'use strict';

const { pipeline } = require('node:stream/promises');
const { ConnectorError, NotFoundError, MethodNotAllowedError } = require('../contract/errors');
const { openVerifiedArtworkStream } = require('../core/artworkFetcher');

const ARTWORK_PROXY_RE = /^\/artwork-proxy\/([^/]+)$/;

/**
 * Ephemeral token-gated streaming proxy route (`GET /artwork-proxy/:grantId`)
 * for URL-pull labs (Prodigi) running with `ARTWORK_MODE=proxy`.
 *
 * Streams SHA-256-verified bytes on-demand from PicPeak with zero disk writes,
 * attaching `X-PicPeak-Lab-Signature` (`webhookSecret` over `${method} ${path}`)
 * server-side so PicPeak never exposes unsigned public links.
 *
 * @param {{
 *   resolveTenant: (req: import('node:http').IncomingMessage) => Promise<import('../tenants/types').TenantConfig>,
 *   grantStore: import('../core/artworkFetcher').ArtworkProxyGrantStore,
 *   fetchImpl?: typeof globalThis.fetch
 * }} deps
 */
function createArtworkProxyHandler({ resolveTenant, grantStore, fetchImpl }) {
  return async function handleArtworkProxy(req, res, pathname) {
    const match = ARTWORK_PROXY_RE.exec(pathname);
    if (!match) {
      return false;
    }

    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      throw new MethodNotAllowedError('GET or HEAD required for /artwork-proxy/:grantId');
    }

    const grantId = match[1];
    const lookup = grantStore.resolve(grantId);
    if (lookup.status === 'not_found') {
      throw new NotFoundError('Artwork proxy grant not found');
    }
    if (lookup.status === 'expired') {
      throw new ConnectorError('Artwork proxy grant has expired', 410, 'ARTWORK_URL_EXPIRED');
    }

    const grant = lookup.grant;
    const tenant = await resolveTenant(req);
    if (tenant.tenantId !== grant.tenantId) {
      throw new NotFoundError('Artwork proxy grant not found');
    }

    const fetched = await openVerifiedArtworkStream({
      sourceUrl: grant.sourceUrl,
      expectedSha256: grant.sha256,
      expectedSizeBytes: grant.sizeBytes,
      webhookSecret: tenant.webhookSecret,
      signed: true,
      method,
      fetchImpl
    });

    res.writeHead(200, {
      'content-type': grant.mimeType || fetched.contentType,
      'content-length': String(grant.sizeBytes),
      etag: `"${grant.sha256}"`,
      'x-content-sha256': grant.sha256,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store'
    });

    if (method === 'HEAD') {
      res.end();
      return true;
    }

    const abort = () => {
      if (!res.writableFinished) {
        fetched.stream.destroy();
      }
    };
    res.once('close', abort);
    try {
      await pipeline(fetched.stream, res);
    } catch (err) {
      if (!res.destroyed) {
        res.destroy(err);
      }
    } finally {
      res.removeListener('close', abort);
    }
    return true;
  };
}

module.exports = {
  ARTWORK_PROXY_RE,
  createArtworkProxyHandler
};
