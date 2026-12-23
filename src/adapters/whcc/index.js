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
  WHCC_BASE_URLS,
  WHCC_ENV_LABELS,
  getOppositeMode,
  resolveWhccBaseUrl,
  createWhccClient
} = require('./client');
const {
  mapQuoteRequestToWhcc,
  mapWhccQuoteResponseToV1,
  mapSubmissionRequestToWhcc,
  mapWhccOrderToSubmissionResponse,
  mapWhccOrderToSubmissionStatusResponse,
  mapWhccError
} = require('./mapper');

const MAX_ARTWORK_BYTES = 268435456; // 256 MiB
const WHCC_FORMATS = Object.freeze(['jpeg', 'png', 'tiff']);
const WHCC_COLOUR_SPACES = Object.freeze(['srgb', 'adobe-rgb-1998']);

/**
 * Creates a WHCC adapter implementing `AdapterInterface`.
 * Never reads `process.env`; all configuration arrives via `tenantConfig`.
 *
 * ASSUMPTION: Endpoint paths (`/Catalog`, `/Order/Quote`, `/Order/Submit`, `/Order`,
 * `/Order/{id}/Cancel`) and payload fields should be verified against a live WHCC
 * sandbox account before production use.
 *
 * @param {{
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 *   maxResponseBytes?: number,
 *   oppositeBaseUrlOverride?: string|null,
 *   now?: () => number
 * }} [options]
 */
function createWhccAdapter(options = {}) {
  const nowFn = options.now || (() => Date.now());

  function buildClient(tenantConfig, baseUrlOverride = tenantConfig.apiBaseUrlOverride) {
    return createWhccClient({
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
        `WHCC authentication failed for LAB_MODE=${client.mode}`,
        'INVALID_API_KEY'
      );
    }
    if (!res.ok) {
      const mapped = mapWhccError(res.status, res.json, {
        fallbackCode: 'WHCC_ERROR',
        fallbackText: res.text,
        apiKey
      });
      throw new ConnectorError(mapped.message, 502, mapped.code);
    }
    const orders = Array.isArray(res.json?.orders) ? res.json.orders : [];
    const exact = orders.find((o) => o && o.merchantReference === submissionId);
    return exact || null;
  }

  const adapter = {
    provider: 'whcc',

    /**
     * Read-only probe verifying `tenantConfig.apiKey` belongs to `tenantConfig.mode`.
     * On 401/403, probes the opposite WHCC environment so a swapped sandbox/live
     * token aborts startup with `MODE_MISMATCH`.
     */
    async verifyModeAndAuth(tenantConfig, probeOptions = {}) {
      const client = buildClient(tenantConfig);
      const res = await client.probeCatalog();
      if (res.ok) {
        return { ok: true, mode: tenantConfig.mode, baseUrl: client.baseUrl };
      }

      if (res.status === 401 || res.status === 403) {
        const oppositeMode = getOppositeMode(tenantConfig.mode);
        const oppositeOverride =
          probeOptions.oppositeBaseUrl ?? options.oppositeBaseUrlOverride ?? null;

        const shouldProbeOpposite = !tenantConfig.apiBaseUrlOverride || Boolean(oppositeOverride);
        if (shouldProbeOpposite) {
          const oppositeUrl = resolveWhccBaseUrl(oppositeMode, oppositeOverride);
          const oppositeClient = buildClient(
            { ...tenantConfig, mode: oppositeMode },
            oppositeUrl
          );
          try {
            const oppositeRes = await oppositeClient.probeCatalog();
            if (oppositeRes.ok) {
              const host = new URL(oppositeUrl).host;
              const label = WHCC_ENV_LABELS[oppositeMode];
              throw new ModeMismatchError(
                `FATAL: LAB_MODE=${tenantConfig.mode} was configured, but WHCC_API_KEY authenticated against WHCC ${label} (${host}). Refusing to start.`,
                { expectedMode: tenantConfig.mode, authenticatedMode: oppositeMode }
              );
            }
          } catch (err) {
            if (err instanceof ModeMismatchError) {
              throw err;
            }
          }
        }

        throw new UnauthorizedError(
          `Invalid WHCC_API_KEY for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }

      const mapped = mapWhccError(res.status, res.json, {
        fallbackCode: 'WHCC_ERROR',
        fallbackText: res.text,
        apiKey: tenantConfig.apiKey
      });
      throw new ConnectorError(
        `WHCC startup probe failed (HTTP ${res.status}): ${mapped.message}`,
        502,
        mapped.code
      );
    },

    async getCapabilities(tenantConfig) {
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenantConfig.mode,
        providerLabel: 'WHCC',
        connectorVersion: '0.2.0',
        capabilities: {
          quote: true,
          cancel: true,
          statusPoll: true,
          requireSignedArtworkFetch: tenantConfig.artworkMode === 'proxy',
          maxArtworkBytes: MAX_ARTWORK_BYTES,
          formats: [...WHCC_FORMATS],
          colourSpaces: [...WHCC_COLOUR_SPACES],
          addressFields: [...ADDRESS_FIELDS]
        },
        webhookEvents: [...WEBHOOK_EVENT_TYPES]
      };
    },

    async createQuote(tenantConfig, quoteReq) {
      const client = buildClient(tenantConfig);
      const res = await client.createQuote(mapQuoteRequestToWhcc(quoteReq));

      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `WHCC authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }
      if (res.status === 400 || res.status === 404 || res.status === 422) {
        const mapped = mapWhccError(res.status, res.json, {
          fallbackCode: 'QUOTE_REJECTED',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 422, mapped.code);
      }
      if (!res.ok) {
        const mapped = mapWhccError(res.status, res.json, {
          fallbackCode: 'WHCC_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      return mapWhccQuoteResponseToV1(res.json, quoteReq, {
        mode: tenantConfig.mode,
        nowMs: nowFn()
      });
    },

    async createSubmission(tenantConfig, submissionReq, ctx = {}) {
      const client = buildClient(tenantConfig);
      const payload = mapSubmissionRequestToWhcc(submissionReq, {
        idempotencyKey: ctx.idempotencyKey,
        resolvedArtwork: ctx.resolvedArtwork || null
      });
      const res = await client.createOrder(payload, { idempotencyKey: payload.idempotencyKey });

      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `WHCC authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }

      if (res.status === 400 || res.status === 422) {
        const mapped = mapWhccError(res.status, res.json, {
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
        const mapped = mapWhccError(res.status, res.json, {
          fallbackCode: 'WHCC_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      const order = res.json?.order || res.json;
      return mapWhccOrderToSubmissionResponse(order, {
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
      return mapWhccOrderToSubmissionStatusResponse(order, {
        mode: tenantConfig.mode,
        submissionId,
        nowIso: new Date(nowFn()).toISOString(),
        apiKey: tenantConfig.apiKey
      });
    },

    async cancelSubmission(tenantConfig, submissionId, cancelReq = {}) {
      const client = buildClient(tenantConfig);
      const order = await findOrderByMerchantReference(client, submissionId, tenantConfig.apiKey);
      const orderId = String(order?.orderId || order?.confirmationId || '');
      if (!order || !orderId) {
        throw new NotFoundError(`Submission "${submissionId}" was not found`);
      }

      const statusLower = String(order.status || '').toLowerCase();
      if (statusLower === 'cancelled' || statusLower === 'canceled') {
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'cancelled',
          affectedExternalOrders: [orderId]
        };
      }

      const hasPackages = Array.isArray(order.packages) && order.packages.length > 0;
      if (order.canCancel === false || statusLower === 'shipped' || statusLower === 'complete' || hasPackages) {
        const reason =
          statusLower === 'shipped' || statusLower === 'complete' || hasPackages
            ? 'Order has already shipped or completed production'
            : 'Cancellation is no longer available for this WHCC order';
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'refused',
          reason,
          affectedExternalOrders: []
        };
      }

      const res = await client.cancelOrder(orderId, cancelReq.reason || '');
      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `WHCC authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }
      if (res.status === 400 || res.status === 409 || res.status === 422) {
        const mapped = mapWhccError(res.status, res.json, {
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
        const mapped = mapWhccError(res.status, res.json, {
          fallbackCode: 'WHCC_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      const updatedOrder = res.json?.order || res.json || {};
      const updatedStatus = String(updatedOrder.status || '').toLowerCase();
      const status =
        updatedStatus === 'cancelled' || updatedStatus === 'canceled'
          ? 'cancelled'
          : 'cancel_pending';

      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenantConfig.mode,
        submissionId,
        status,
        affectedExternalOrders: [orderId]
      };
    },

    /**
     * Zero-trust WHCC inbound webhook verification:
     * Ignores status fields inside the inbound callback body, extracts the order ID
     * (`OrderId` / `orderId`), fetches authoritative state via `GET /Order/{id}`,
     * validates `merchantReference` is a PicPeak UUID, and returns `WebhookEventEnvelope[]`.
     */
    async parseAndVerifyInboundWebhook(tenantConfig, { rawBody }) {
      if (!tenantConfig.connectionId) {
        throw new ConfigurationError(
          'PICPEAK_CONNECTION_ID is required to process inbound WHCC webhooks'
        );
      }
      const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        throw new ValidationError('Inbound WHCC webhook body must be valid JSON', null, 'INVALID_JSON');
      }
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        throw new ValidationError('Inbound WHCC webhook body must be a JSON object');
      }

      const orderId =
        (typeof event.orderId === 'string' && event.orderId.trim()) ||
        (typeof event.OrderId === 'string' && event.OrderId.trim()) ||
        (typeof event.ConfirmationID === 'string' && event.ConfirmationID.trim()) ||
        null;
      if (!orderId) {
        throw new ValidationError('Inbound WHCC webhook missing order identifier (orderId)');
      }

      const client = buildClient(tenantConfig);
      const res = await client.getOrderById(orderId);
      if (res.status === 404) {
        return [];
      }
      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `WHCC authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }
      if (!res.ok) {
        const mapped = mapWhccError(res.status, res.json, {
          fallbackCode: 'WHCC_ERROR',
          fallbackText: res.text,
          apiKey: tenantConfig.apiKey
        });
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      const order = res.json?.order || res.json;
      const merchantReference = order?.merchantReference;
      if (typeof merchantReference !== 'string' || !UUID_RE.test(merchantReference)) {
        return [];
      }

      const statusResponse = mapWhccOrderToSubmissionStatusResponse(order, {
        mode: tenantConfig.mode,
        submissionId: merchantReference,
        nowIso: new Date(nowFn()).toISOString(),
        apiKey: tenantConfig.apiKey
      });

      const eventId = typeof event.eventId === 'string' && event.eventId.trim()
        ? event.eventId.trim()
        : undefined;
      const occurredAt = typeof event.timestamp === 'string' && Number.isFinite(Date.parse(event.timestamp))
        ? new Date(Date.parse(event.timestamp)).toISOString()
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
 * Fetches recent WHCC orders for the optional NAT-friendly status poller.
 * Only returns orders whose `merchantReference` is a valid PicPeak submission UUID.
 */
async function listWhccSubmissionStatuses(tenantConfig, options = {}) {
  const client = createWhccClient({
    mode: tenantConfig.mode,
    apiKey: tenantConfig.apiKey,
    baseUrlOverride: tenantConfig.apiBaseUrlOverride,
    timeoutMs: options.timeoutMs,
    maxResponseBytes: options.maxResponseBytes,
    fetchImpl: options.fetchImpl
  });
  const res = await client.listOrders({ limit: options.limit ?? 100 });
  if (!res.ok) {
    const mapped = mapWhccError(res.status, res.json, {
      fallbackCode: 'WHCC_ERROR',
      fallbackText: res.text,
      apiKey: tenantConfig.apiKey
    });
    throw new ConnectorError(`WHCC status poll failed: ${mapped.message}`, 502, mapped.code);
  }
  const orders = Array.isArray(res.json?.orders) ? res.json.orders : [];
  const nowIso = new Date((options.now || (() => Date.now()))()).toISOString();
  const statuses = [];
  for (const order of orders) {
    if (typeof order?.merchantReference !== 'string' || !UUID_RE.test(order.merchantReference)) {
      continue;
    }
    statuses.push(
      mapWhccOrderToSubmissionStatusResponse(order, {
        mode: tenantConfig.mode,
        submissionId: order.merchantReference,
        nowIso,
        apiKey: tenantConfig.apiKey
      })
    );
  }
  return statuses;
}

const whccAdapter = createWhccAdapter();

module.exports = {
  WHCC_BASE_URLS,
  createWhccAdapter,
  listWhccSubmissionStatuses,
  whccAdapter
};
