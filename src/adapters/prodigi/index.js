'use strict';

const {
  ConnectorError,
  ValidationError,
  ConfigurationError,
  ModeMismatchError,
  UnauthorizedError,
  NotFoundError
} = require('../../contract/errors');
const {
  CONTRACT_VERSION,
  ADDRESS_FIELDS,
  WEBHOOK_EVENT_TYPES,
  UUID_RE
} = require('../../contract/schema');
const { assertAdapterInterface } = require('../base');
const { buildWebhookEnvelope } = require('../../core/webhookRelay');
const {
  PRODIGI_BASE_URLS,
  assertProdigiV5KeyPrefix,
  createProdigiClient
} = require('./client');
const {
  normalizeProdigiIdempotencyKey,
  mapQuoteRequestToProdigi,
  mapProdigiQuoteResponseToV1,
  mapSubmissionRequestToProdigi,
  mapProdigiOrderToSubmissionResponse,
  mapProdigiOrderToSubmissionStatusResponse,
  mapProdigiError
} = require('./mapper');

const MAX_ARTWORK_BYTES = 268435456; // 256 MiB
const PRODIGI_FORMATS = Object.freeze(['jpeg', 'png']);
const PRODIGI_COLOUR_SPACES = Object.freeze(['srgb']);

/**
 * Creates a Prodigi API v5 adapter implementing `AdapterInterface`.
 * Never reads `process.env`; all configuration arrives via `tenantConfig`.
 *
 * Verified live against `https://api.prodigi.com/v5` (`sandbox_` key prefix).
 *
 * @param {{
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 *   maxResponseBytes?: number,
 *   now?: () => number
 * }} [options]
 */
function createProdigiAdapter(options = {}) {
  const nowFn = options.now || (() => Date.now());

  function buildClient(tenantConfig, baseUrlOverride = tenantConfig.apiBaseUrlOverride) {
    return createProdigiClient({
      mode: tenantConfig.mode,
      apiKey: tenantConfig.apiKey,
      baseUrlOverride,
      timeoutMs: options.timeoutMs,
      maxResponseBytes: options.maxResponseBytes,
      fetchImpl: options.fetchImpl
    });
  }

  async function findOrderByMerchantReference(client, submissionId, apiKey) {
    const res = await client.listOrders({ merchantReference: submissionId });
    if (res.status === 404) {
      return null;
    }
    if (res.status === 401 || res.status === 403) {
      throw new UnauthorizedError(
        `Prodigi authentication failed for mode "${client.mode}"`,
        'INVALID_API_KEY'
      );
    }
    if (!res.ok) {
      const mapped = mapProdigiError(res.status, res.json, {
        fallbackCode: 'PRODIGI_ERROR',
        fallbackText: res.text,
        apiKey
      });
      throw new ConnectorError(mapped.message, 502, mapped.code);
    }
    const orders = Array.isArray(res.json?.data) ? res.json.data : [];
    const exact = orders.find((o) => o && o.merchantReference === submissionId);
    return exact || null;
  }

  const adapter = {
    provider: 'prodigi',

    /**
     * Mode-and-auth probe for Prodigi v5:
     * 1) Validates key prefix (`sandbox_` vs `live_`) strictly matches `tenantConfig.mode`
     *    before hitting the network (throws `ModeMismatchError` immediately on swapped keys).
     * 2) Performs read-only `GET /v5/orders?limit=1` to confirm the key is active.
     */
    async verifyModeAndAuth(tenantConfig) {
      assertProdigiV5KeyPrefix(tenantConfig.mode, tenantConfig.apiKey);

      const client = buildClient(tenantConfig);
      const res = await client.listOrders({ limit: 1 });
      if (res.ok) {
        return { ok: true, mode: tenantConfig.mode, baseUrl: client.baseUrl };
      }
      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `Invalid PRODIGI_API_KEY for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }

      const mapped = mapProdigiError(res.status, res.json, {
        fallbackCode: 'PRODIGI_ERROR',
        fallbackText: res.text,
        apiKey: tenantConfig.apiKey
      });
      throw new ConnectorError(
        `Prodigi v5 startup probe failed (HTTP ${res.status}): ${mapped.message}`,
        502,
        mapped.code
      );
    },

    async getCapabilities(tenantConfig) {
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenantConfig.mode,
        providerLabel: 'Prodigi',
        connectorVersion: '0.4.0',
        capabilities: {
          quote: true,
          cancel: true,
          statusPoll: true,
          requireSignedArtworkFetch: tenantConfig.artworkMode === 'proxy',
          maxArtworkBytes: MAX_ARTWORK_BYTES,
          formats: [...PRODIGI_FORMATS],
          colourSpaces: [...PRODIGI_COLOUR_SPACES],
          addressFields: [...ADDRESS_FIELDS]
        },
        webhookEvents: [...WEBHOOK_EVENT_TYPES]
      };
    },

    async createQuote(tenantConfig, quoteReq) {
      const client = buildClient(tenantConfig);
      const res = await client.createOrderQuote(mapQuoteRequestToProdigi(quoteReq));

      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `Prodigi authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }
      if (res.status === 400 || res.status === 404 || res.status === 422) {
        const mapped = mapProdigiError(res.status, res.json, {
          fallbackCode: 'QUOTE_REJECTED',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 422, mapped.code);
      }
      if (!res.ok) {
        const mapped = mapProdigiError(res.status, res.json, {
          fallbackCode: 'PRODIGI_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      return mapProdigiQuoteResponseToV1(res.json, quoteReq, {
        mode: tenantConfig.mode,
        nowMs: nowFn()
      });
    },

    async createSubmission(tenantConfig, submissionReq, ctx = {}) {
      const client = buildClient(tenantConfig);
      const payload = mapSubmissionRequestToProdigi(submissionReq, {
        resolvedArtwork: ctx.resolvedArtwork || null
      });
      const idempotencyKey = ctx.idempotencyKey
        ? normalizeProdigiIdempotencyKey(ctx.idempotencyKey)
        : undefined;
      const res = await client.createOrder(payload, { idempotencyKey });

      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `Prodigi authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }

      if (res.status === 400 || res.status === 422) {
        const mapped = mapProdigiError(res.status, res.json, {
          fallbackCode: 'SUBMISSION_REJECTED',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId: submissionReq.submissionId,
          status: 'rejected',
          externalOrders: [],
          rejectionCode: mapped.code,
          rejectionMessage: mapped.message
        };
      }

      if (!res.ok) {
        const mapped = mapProdigiError(res.status, res.json, {
          fallbackCode: 'PRODIGI_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      const order = res.json?.data || res.json;
      return mapProdigiOrderToSubmissionResponse(order, {
        mode: tenantConfig.mode,
        submissionId: submissionReq.submissionId,
        apiKey: tenantConfig.apiKey
      });
    },

    async getSubmission(tenantConfig, submissionId) {
      const client = buildClient(tenantConfig);
      const order = await findOrderByMerchantReference(client, submissionId, tenantConfig.apiKey);
      if (!order) {
        return null;
      }
      return mapProdigiOrderToSubmissionStatusResponse(order, {
        mode: tenantConfig.mode,
        submissionId,
        nowIso: new Date(nowFn()).toISOString(),
        apiKey: tenantConfig.apiKey
      });
    },

    async cancelSubmission(tenantConfig, submissionId) {
      const client = buildClient(tenantConfig);
      const order = await findOrderByMerchantReference(client, submissionId, tenantConfig.apiKey);
      if (!order || !order.id) {
        throw new NotFoundError(`Submission "${submissionId}" was not found`);
      }

      const statusLower = String(order.status || '').toLowerCase();
      if (statusLower === 'cancelled' || statusLower === 'canceled') {
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'cancelled',
          affectedExternalOrders: [String(order.id)]
        };
      }

      const allowed = Array.isArray(order.allowedActions) ? order.allowedActions : null;
      const hasShipments = Array.isArray(order.shipments) && order.shipments.length > 0;
      const explicitlyBlocked = allowed !== null && allowed.length > 0 && !allowed.includes('cancel');

      if (explicitlyBlocked || statusLower === 'complete' || statusLower === 'shipped' || hasShipments) {
        const reason =
          statusLower === 'complete' || statusLower === 'shipped' || hasShipments
            ? 'Order has already shipped or completed production'
            : 'Cancellation is no longer available for this Prodigi order';
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'refused',
          reason,
          affectedExternalOrders: []
        };
      }

      const res = await client.cancelOrder(String(order.id));
      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `Prodigi authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }
      if (res.status === 400 || res.status === 409 || res.status === 422) {
        const mapped = mapProdigiError(res.status, res.json, {
          fallbackCode: 'CANCEL_REFUSED',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'refused',
          reason: mapped.message,
          affectedExternalOrders: []
        };
      }
      if (!res.ok) {
        const mapped = mapProdigiError(res.status, res.json, {
          fallbackCode: 'PRODIGI_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      const updatedOrder = res.json?.data || null;
      const updatedStatus = String(updatedOrder?.status || '').toLowerCase();
      const status =
        updatedStatus === 'cancelled' || updatedStatus === 'canceled'
          ? 'cancelled'
          : 'cancel_pending';

      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenantConfig.mode,
        submissionId,
        status,
        affectedExternalOrders: [String(order.id)]
      };
    },

    /**
     * Zero-trust Prodigi v5 inbound webhook verification:
     * Ignores status fields inside the inbound event body, extracts the order ID
     * (`subject` / `data.order.id` / `orderId`), fetches authoritative state via
     * `GET /v5/orders/{orderId}`, validates `merchantReference` is a PicPeak UUID,
     * and returns strict `WebhookEventEnvelope[]`.
     */
    async parseAndVerifyInboundWebhook(tenantConfig, { rawBody }) {
      if (!tenantConfig.connectionId) {
        throw new ConfigurationError(
          'PICPEAK_CONNECTION_ID is required to process inbound Prodigi webhooks'
        );
      }
      const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        throw new ValidationError('Inbound Prodigi webhook body must be valid JSON', null, 'INVALID_JSON');
      }
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new ValidationError('Inbound Prodigi webhook body must be a JSON object');
      }

      const orderId =
        (typeof event.subject === 'string' && event.subject.trim()) ||
        (typeof event.orderId === 'string' && event.orderId.trim()) ||
        (typeof event.data?.order?.id === 'string' && event.data.order.id.trim()) ||
        (typeof event.data?.id === 'string' && event.data.id.trim()) ||
        null;
      if (!orderId) {
        throw new ValidationError('Inbound Prodigi webhook missing order identifier (subject)');
      }

      const client = buildClient(tenantConfig);
      const res = await client.getOrderById(orderId);
      if (res.status === 404) {
        return [];
      }
      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `Prodigi authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }
      if (!res.ok) {
        const mapped = mapProdigiError(res.status, res.json, {
          fallbackCode: 'PRODIGI_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      const order = res.json?.data || res.json;
      const merchantReference = order?.merchantReference;
      if (typeof merchantReference !== 'string' || !UUID_RE.test(merchantReference)) {
        return [];
      }

      const statusResponse = mapProdigiOrderToSubmissionStatusResponse(order, {
        mode: tenantConfig.mode,
        submissionId: merchantReference,
        nowIso: new Date(nowFn()).toISOString(),
        apiKey: tenantConfig.apiKey
      });

      const eventId = typeof event.id === 'string' && event.id.trim()
        ? event.id.trim()
        : undefined;
      const occurredAt = typeof event.time === 'string' && Number.isFinite(Date.parse(event.time))
        ? new Date(Date.parse(event.time)).toISOString()
        : undefined;

      const envelope = buildWebhookEnvelope({
        tenantConfig,
        submissionId: merchantReference,
        eventId,
        occurredAt,
        statusResponse
      });
      return [envelope];
    }
  };

  return assertAdapterInterface(adapter);
}

/**
 * Fetches recent Prodigi v5 orders for the optional NAT-friendly status poller.
 * Only returns orders whose `merchantReference` is a valid PicPeak submission UUID.
 */
async function listProdigiSubmissionStatuses(tenantConfig, options = {}) {
  const client = createProdigiClient({
    mode: tenantConfig.mode,
    apiKey: tenantConfig.apiKey,
    baseUrlOverride: tenantConfig.apiBaseUrlOverride,
    timeoutMs: options.timeoutMs,
    maxResponseBytes: options.maxResponseBytes,
    fetchImpl: options.fetchImpl
  });
  const res = await client.listOrders({ limit: options.limit ?? 100 });
  if (!res.ok) {
    const mapped = mapProdigiError(res.status, res.json, {
      fallbackCode: 'PRODIGI_ERROR',
      fallbackText: res.text,
      apiKey: tenantConfig.apiKey
    });
    throw new ConnectorError(`Prodigi v5 status poll failed: ${mapped.message}`, 502, mapped.code);
  }
  const orders = Array.isArray(res.json?.data) ? res.json.data : [];
  const nowIso = new Date((options.now || (() => Date.now()))()).toISOString();
  const statuses = [];
  for (const order of orders) {
    if (typeof order?.merchantReference !== 'string' || !UUID_RE.test(order.merchantReference)) {
      continue;
    }
    statuses.push(
      mapProdigiOrderToSubmissionStatusResponse(order, {
        mode: tenantConfig.mode,
        submissionId: order.merchantReference,
        nowIso,
        apiKey: tenantConfig.apiKey
      })
    );
  }
  return statuses;
}

const prodigiAdapter = createProdigiAdapter();

module.exports = {
  PRODIGI_BASE_URLS,
  createProdigiAdapter,
  listProdigiSubmissionStatuses,
  prodigiAdapter
};
