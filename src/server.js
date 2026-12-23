'use strict';

const http = require('node:http');
const {
  ConnectorError,
  ConfigurationError,
  ValidationError,
  PayloadTooLargeError,
  NotImplementedError,
  toErrorResponse
} = require('./contract/errors');
const { createTenantResolver } = require('./tenants/resolver');
const { redactTenantConfig } = require('./tenants/singleTenantShim');
const { createResolveTenantMiddleware } = require('./middleware/resolveTenant');
const { createVerifyOutboundHmacMiddleware } = require('./middleware/verifyOutboundHmac');
const { IdempotencyCache } = require('./core/idempotencyCache');
const { ArtworkProxyGrantStore } = require('./core/artworkFetcher');
const { createWebhookRelay } = require('./core/webhookRelay');
const { createStatusPoller } = require('./core/statusPoller');
const { createAdapterRegistry } = require('./adapters/registry');
const { listProdigiSubmissionStatuses } = require('./adapters/prodigi');
const { listWhccSubmissionStatuses } = require('./adapters/whcc');
const { createConnectorV1Handler } = require('./routes/connectorV1');
const { createArtworkProxyHandler } = require('./routes/artworkProxy');
const { createLabWebhooksHandler } = require('./routes/labWebhooks');

const DEFAULT_PORT = 8080;
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function readRawBody(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        settled = true;
        reject(new PayloadTooLargeError(`Request body exceeds ${maxBodyBytes} bytes`));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'x-content-type-options': 'nosniff',
    ...extraHeaders
  });
  res.end(body);
}

function extractPathname(req) {
  const rawUrl = req.url || '/';
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    return parsed.pathname;
  } catch {
    throw new ValidationError('Request target URL is malformed');
  }
}

function parsePort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_PORT;
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new ConfigurationError('PORT must be an integer between 0 and 65535');
  }
  const value = Number(str);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65535) {
    throw new ConfigurationError('PORT must be an integer between 0 and 65535');
  }
  return value;
}

/**
 * Creates an HTTP server implementing `print-lab-connector/v1` without binding to a port.
 *
 * @param {{
 *   tenantResolver?: import('./tenants/types').TenantResolver,
 *   tenantConfig?: import('./tenants/types').TenantConfig,
 *   env?: NodeJS.ProcessEnv,
 *   adapterRegistry?: ReturnType<typeof createAdapterRegistry>,
 *   idempotencyCache?: IdempotencyCache,
 *   maxBodyBytes?: number,
 *   signatureToleranceSeconds?: number,
 *   nowSeconds?: () => number,
 *   logger?: { info: Function, error: Function }
 * }} [options]
 */
function createAppServer(options = {}) {
  const tenantResolver = createTenantResolver({
    resolver: options.tenantResolver,
    tenantConfig: options.tenantConfig,
    env: options.env
  });
  const adapterRegistry = options.adapterRegistry || createAdapterRegistry();
  const idempotencyCache = options.idempotencyCache || new IdempotencyCache();
  const grantStore = options.grantStore || new ArtworkProxyGrantStore();
  const webhookRelay = options.webhookRelay || createWebhookRelay({ fetchImpl: options.webhookFetchImpl });
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const logger = options.logger || console;

  const resolveTenant = createResolveTenantMiddleware(tenantResolver);
  const verifyOutboundHmac = createVerifyOutboundHmacMiddleware({
    toleranceSeconds: options.signatureToleranceSeconds,
    nowSeconds: options.nowSeconds
  });

  const handleV1 = createConnectorV1Handler({
    resolveTenant,
    verifyOutboundHmac,
    adapterRegistry,
    idempotencyCache,
    grantStore
  });
  const handleArtworkProxy = createArtworkProxyHandler({
    resolveTenant,
    grantStore,
    fetchImpl: options.artworkFetchImpl
  });
  const handleLabWebhook = createLabWebhooksHandler({
    resolveTenant,
    adapterRegistry,
    webhookRelay
  });

  const server = http.createServer(async (req, res) => {
    try {
      const pathname = extractPathname(req);

      // Zero-disk streaming artwork proxy handles its own response lifecycle.
      const proxied = await handleArtworkProxy(req, res, pathname);
      if (proxied) {
        return;
      }

      const rawBody = await readRawBody(req, maxBodyBytes);

      const webhookResult = await handleLabWebhook(req, pathname, rawBody);
      if (webhookResult !== null) {
        sendJson(res, webhookResult.statusCode, webhookResult.body);
        return;
      }

      const result = await handleV1(req, pathname, rawBody);
      sendJson(res, result.statusCode, result.body);
    } catch (err) {
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      const mode = req.tenant?.mode || 'test';
      const statusCode = err instanceof ConnectorError ? err.statusCode : 500;
      if (statusCode >= 500 && !(err instanceof ConnectorError)) {
        logger.error('[picpeak-lab-connector] unexpected error', err?.message || err);
      }
      const extraHeaders = statusCode === 413 ? { connection: 'close' } : {};
      sendJson(res, statusCode, toErrorResponse(err, mode), extraHeaders);
    }
  });

  return server;
}

async function runStartupProbe(tenant, adapterRegistry, env = process.env) {
  const skip = String(env.SKIP_STARTUP_PROBE || '').trim().toLowerCase() === 'true';
  if (skip) {
    return { skipped: true };
  }
  const adapter = adapterRegistry.getAdapter(tenant.provider);
  try {
    return await adapter.verifyModeAndAuth(tenant);
  } catch (err) {
    if (err instanceof NotImplementedError) {
      return { skipped: true, reason: err.code };
    }
    throw err;
  }
}

async function startFromEnv() {
  const port = parsePort(process.env.PORT);
  const host = process.env.HOST || DEFAULT_HOST;
  const tenantResolver = createTenantResolver({ env: process.env });
  const initialTenant = tenantResolver.resolve(null);
  const adapterRegistry = createAdapterRegistry();

  await runStartupProbe(initialTenant, adapterRegistry, process.env);

  const webhookRelay = createWebhookRelay();
  const server = createAppServer({ tenantResolver, adapterRegistry, webhookRelay });

  const poller = createStatusPoller({
    tenantConfig: initialTenant,
    webhookRelay,
    fetchStatuses: async (tenant) => {
      if (tenant.provider === 'prodigi') {
        return listProdigiSubmissionStatuses(tenant);
      }
      if (tenant.provider === 'whcc') {
        return listWhccSubmissionStatuses(tenant);
      }
      return [];
    }
  });

  server.listen(port, host, () => {
    console.info(
      '[picpeak-lab-connector] listening',
      JSON.stringify({ host, port, tenant: redactTenantConfig(initialTenant) })
    );
    poller.start();
  });

  const shutdown = (signal) => {
    console.info(`[picpeak-lab-connector] received ${signal}, shutting down`);
    poller.stop();
    server.close(() => {
      process.exit(0);
    });
    server.closeIdleConnections?.();
    setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(1);
    }, 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  startFromEnv().catch((err) => {
    console.error(`[picpeak-lab-connector] startup failed: ${err?.message || err}`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_PORT,
  DEFAULT_HOST,
  DEFAULT_MAX_BODY_BYTES,
  runStartupProbe,
  startFromEnv,
  createAppServer
};
