'use strict';

const {
  ValidationError,
  NotFoundError,
  MethodNotAllowedError,
  ModeMismatchError
} = require('../contract/errors');
const {
  CONTRACT_VERSION,
  IDEMPOTENCY_HEADER,
  assertModeParity,
  validateIdempotencyKey,
  validateSubmissionId,
  validateCapabilitiesResponse,
  validateQuoteRequest,
  validateQuoteResponse,
  validateSubmissionRequest,
  validateSubmissionResponse,
  validateSubmissionStatusResponse,
  validateCancelRequest,
  validateCancelResponse
} = require('../contract/schema');
const { hashRequestPayload } = require('../core/idempotencyCache');
const { resolveArtworkForSubmission } = require('../core/artworkFetcher');

const SUBMISSION_ITEM_RE = /^\/v1\/submissions\/([^/]+)$/;
const SUBMISSION_CANCEL_RE = /^\/v1\/submissions\/([^/]+)\/cancel$/;

function parseJsonBody(rawBody) {
  const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  if (text.trim().length === 0) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError('Request body must be valid JSON', null, 'INVALID_JSON');
  }
}

function getHeader(req, name) {
  const value = req.headers ? req.headers[name] : undefined;
  return Array.isArray(value) ? value[0] : value;
}

function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ValidationError('Invalid URL path parameter encoding');
  }
}

function assertResponseMode(response, tenant) {
  if (response.mode !== tenant.mode) {
    throw new ModeMismatchError(
      `Adapter returned mode "${response.mode}" for tenant configured in "${tenant.mode}" mode`,
      { expectedMode: tenant.mode, actualMode: response.mode }
    );
  }
  return response;
}

/**
 * Builds the `print-lab-connector/v1` route handler.
 *
 * @param {{
 *   resolveTenant: (req: import('node:http').IncomingMessage) => Promise<import('../tenants/types').TenantConfig>,
 *   verifyOutboundHmac: (req: import('node:http').IncomingMessage, rawBody: Buffer) => Object,
 *   adapterRegistry: { getAdapter: (provider: string) => import('../tenants/types').AdapterInterface },
 *   idempotencyCache: import('../core/idempotencyCache').IdempotencyCache
 * }} deps
 */
function createConnectorV1Handler({
  resolveTenant,
  verifyOutboundHmac,
  adapterRegistry,
  idempotencyCache,
  grantStore = null
}) {
  return async function handleRequest(req, pathname, rawBody) {
    const method = (req.method || 'GET').toUpperCase();

    // Unauthenticated liveness probe (exposes no tenant config or secrets).
    if (pathname === '/healthz') {
      if (method !== 'GET') {
        throw new MethodNotAllowedError('GET required for /healthz');
      }
      return {
        statusCode: 200,
        body: {
          status: 'ok',
          service: 'picpeak-lab-connector',
          contractVersion: CONTRACT_VERSION
        }
      };
    }

    if (!pathname.startsWith('/v1/')) {
      throw new NotFoundError(`Route not found: ${method} ${pathname}`);
    }

    // Tenant resolution and outbound HMAC verification guard all /v1/* endpoints.
    const tenant = await resolveTenant(req);
    verifyOutboundHmac(req, rawBody);

    // GET /v1/capabilities
    if (pathname === '/v1/capabilities') {
      if (method !== 'GET') {
        throw new MethodNotAllowedError('GET required for /v1/capabilities');
      }
      const adapter = adapterRegistry.getAdapter(tenant.provider);
      const result = await adapter.getCapabilities(tenant);
      const validated = validateCapabilitiesResponse(result);
      assertResponseMode(validated, tenant);
      return { statusCode: 200, body: validated };
    }

    // POST /v1/quotes
    if (pathname === '/v1/quotes') {
      if (method !== 'POST') {
        throw new MethodNotAllowedError('POST required for /v1/quotes');
      }
      const payload = parseJsonBody(rawBody);
      const validatedReq = validateQuoteRequest(payload);
      assertModeParity(validatedReq.mode, tenant.mode, 'QuoteRequest.mode');
      const adapter = adapterRegistry.getAdapter(tenant.provider);
      const result = await adapter.createQuote(tenant, validatedReq);
      const validatedRes = validateQuoteResponse(result);
      assertResponseMode(validatedRes, tenant);
      return { statusCode: 200, body: validatedRes };
    }

    // POST /v1/submissions
    if (pathname === '/v1/submissions') {
      if (method !== 'POST') {
        throw new MethodNotAllowedError('POST required for /v1/submissions');
      }
      const idempotencyKey = validateIdempotencyKey(getHeader(req, IDEMPOTENCY_HEADER));
      const payload = parseJsonBody(rawBody);
      const validatedReq = validateSubmissionRequest(payload);
      // Enforce mode parity before querying or mutating the idempotency cache.
      assertModeParity(validatedReq.mode, tenant.mode, 'SubmissionRequest.mode');

      const requestHash = hashRequestPayload(validatedReq);
      const cached = idempotencyCache.lookup(idempotencyKey, requestHash);
      if (cached) {
        return { statusCode: cached.statusCode, body: cached.response };
      }

      const resolvedArtwork = resolveArtworkForSubmission({
        tenantConfig: tenant,
        submissionReq: validatedReq,
        grantStore
      });

      const adapter = adapterRegistry.getAdapter(tenant.provider);
      const result = await adapter.createSubmission(tenant, validatedReq, {
        idempotencyKey,
        resolvedArtwork
      });
      const validatedRes = validateSubmissionResponse(result);
      assertResponseMode(validatedRes, tenant);

      let statusCode = 201;
      let replayStatusCode = 200;
      if (validatedRes.status === 'queued') {
        statusCode = 202;
        replayStatusCode = 200;
      } else if (validatedRes.status === 'rejected') {
        statusCode = 422;
        replayStatusCode = 422;
      }

      idempotencyCache.set(idempotencyKey, requestHash, replayStatusCode, validatedRes);
      return { statusCode, body: validatedRes };
    }

    // POST /v1/submissions/:submissionId/cancel
    const cancelMatch = SUBMISSION_CANCEL_RE.exec(pathname);
    if (cancelMatch) {
      if (method !== 'POST') {
        throw new MethodNotAllowedError('POST required for /v1/submissions/:submissionId/cancel');
      }
      const submissionId = validateSubmissionId(safeDecodeParam(cancelMatch[1]));
      const payload = parseJsonBody(rawBody);
      const validatedReq = validateCancelRequest(payload);
      assertModeParity(validatedReq.mode, tenant.mode, 'CancelRequest.mode');
      const adapter = adapterRegistry.getAdapter(tenant.provider);
      const result = await adapter.cancelSubmission(tenant, submissionId, validatedReq);
      const validatedRes = validateCancelResponse(result);
      assertResponseMode(validatedRes, tenant);
      return { statusCode: 200, body: validatedRes };
    }

    // GET /v1/submissions/:submissionId
    const itemMatch = SUBMISSION_ITEM_RE.exec(pathname);
    if (itemMatch) {
      if (method !== 'GET') {
        throw new MethodNotAllowedError('GET required for /v1/submissions/:submissionId');
      }
      const submissionId = validateSubmissionId(safeDecodeParam(itemMatch[1]));
      const adapter = adapterRegistry.getAdapter(tenant.provider);
      const result = await adapter.getSubmission(tenant, submissionId);
      if (result === null || result === undefined) {
        throw new NotFoundError(`Submission "${submissionId}" was not found`);
      }
      const validatedRes = validateSubmissionStatusResponse(result);
      assertResponseMode(validatedRes, tenant);
      return { statusCode: 200, body: validatedRes };
    }

    throw new NotFoundError(`Route not found: ${method} ${pathname}`);
  };
}

module.exports = {
  createConnectorV1Handler
};
