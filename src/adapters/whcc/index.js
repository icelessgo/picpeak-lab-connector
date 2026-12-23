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
  WHCC_API_VERSION,
  getOppositeMode,
  resolveWhccBaseUrl,
  createWhccClient
} = require('./client');
const {
  normalizeWhccIdempotencyKey,
  mapItemsToConfiguredProducts,
  mapBasketPayloadToWhcc,
  mapWhccCalculateResponseToV1,
  mapWhccSubmissionToCreateResponse,
  mapWhccSubmissionToStatusResponse,
  mapWhccError
} = require('./mapper');

const MAX_ARTWORK_BYTES = 268435456; // 256 MiB
const WHCC_FORMATS = Object.freeze(['jpeg', 'png']);
const WHCC_COLOUR_SPACES = Object.freeze(['srgb']);

/**
 * Creates a WHCC Fulfillment API (`2026-10`) adapter implementing `AdapterInterface`.
 * Never reads `process.env`; all configuration arrives via `tenantConfig`.
 *
 * Verified against live `https://apis-stage.whcc.com/api/openapi.json` (`2026-10`).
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

  function handleAuthOrError(res, mode, apiKey, fallbackCode = 'WHCC_ERROR') {
    if (res.status === 401 || res.status === 403) {
      throw new UnauthorizedError(
        `WHCC authentication failed for LAB_MODE=${mode}`,
        'INVALID_API_KEY'
      );
    }
    const mapped = mapWhccError(res.status, res.json, {
      fallbackCode,
      fallbackText: res.text,
      apiKey
    });
    return mapped;
  }

  async function buildConfiguredProducts(client, tenantConfig, items, { resolvedArtwork = null, includeImages = false, rejectStatus = 422 } = {}) {
    const cpPayload = mapItemsToConfiguredProducts(items, { resolvedArtwork, includeImages });
    const cpRes = await client.createConfiguredProducts(cpPayload);
    if (cpRes.status === 401 || cpRes.status === 403) {
      throw new UnauthorizedError(
        `WHCC authentication failed for LAB_MODE=${tenantConfig.mode}`,
        'INVALID_API_KEY'
      );
    }
    if (cpRes.status === 400 || cpRes.status === 404 || cpRes.status === 422) {
      const mapped = mapWhccError(cpRes.status, cpRes.json, {
        fallbackCode: 'UNKNOWN_SKU',
        fallbackText: cpRes.text,
        apiKey: tenantConfig.apiKey
      });
      if (rejectStatus === 'return_rejection') {
        return { ok: false, mapped };
      }
      throw new ConnectorError(mapped.message, rejectStatus, mapped.code);
    }
    if (!cpRes.ok) {
      const mapped = handleAuthOrError(cpRes, tenantConfig.mode, tenantConfig.apiKey);
      throw new ConnectorError(mapped.message, 502, mapped.code);
    }

    const cpItems = Array.isArray(cpRes.json?.items) ? cpRes.json.items : [];
    if (cpItems.length !== items.length) {
      throw new ConnectorError(
        'WHCC configured-products returned an unexpected number of items',
        502,
        'WHCC_INVALID_RESPONSE'
      );
    }
    const ids = cpItems.map((entry) => entry?.configuredProductId).filter(Boolean);
    if (ids.length !== items.length) {
      throw new ConnectorError(
        'WHCC configured-products response is missing configuredProductId',
        502,
        'WHCC_INVALID_RESPONSE'
      );
    }
    return { ok: true, configuredProductIds: ids };
  }

  async function findSubmissionByReference(client, submissionId, mode, apiKey) {
    const res = await client.listSubmissions({ reference: submissionId, limit: 25 });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      const mapped = handleAuthOrError(res, mode, apiKey);
      throw new ConnectorError(mapped.message, 502, mapped.code);
    }
    const submissions = Array.isArray(res.json?.submissions) ? res.json.submissions : [];
    const exact = submissions.find((s) => s && s.reference === submissionId);
    if (!exact) {
      return null;
    }
    if (exact.id) {
      const detailRes = await client.getSubmissionById(String(exact.id));
      if (detailRes.ok && detailRes.json) {
        return detailRes.json;
      }
    }
    return exact;
  }

  async function fetchOrderDetails(client, submission) {
    const details = new Map();
    const orders = Array.isArray(submission?.orders) ? submission.orders : [];
    for (const order of orders) {
      const orderId = order?.id;
      if (!orderId) continue;
      const res = await client.getOrderById(String(orderId));
      if (res.ok && res.json) {
        details.set(String(orderId), res.json.order || res.json);
      }
    }
    return details;
  }

  const adapter = {
    provider: 'whcc',

    /**
     * Read-only probe calling `GET /v1/fulfillment/account`.
     * On `401/403`, probes the opposite WHCC environment so a swapped staging/live
     * `sk_` key aborts startup with `MODE_MISMATCH`.
     */
    async verifyModeAndAuth(tenantConfig, probeOptions = {}) {
      const client = buildClient(tenantConfig);
      const res = await client.getAccount();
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
            const oppositeRes = await oppositeClient.getAccount();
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
        connectorVersion: '0.3.0',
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
      const cp = await buildConfiguredProducts(client, tenantConfig, quoteReq.items, {
        includeImages: false,
        rejectStatus: 422
      });

      const calcPayload = mapBasketPayloadToWhcc({
        req: quoteReq,
        configuredProductIds: cp.configuredProductIds
      });
      const res = await client.calculateSubmission(calcPayload);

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
        const mapped = handleAuthOrError(res, tenantConfig.mode, tenantConfig.apiKey);
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      return mapWhccCalculateResponseToV1(res.json, quoteReq, {
        mode: tenantConfig.mode,
        nowMs: nowFn(),
        apiKey: tenantConfig.apiKey
      });
    },

    async createSubmission(tenantConfig, submissionReq, ctx = {}) {
      const client = buildClient(tenantConfig);
      const cp = await buildConfiguredProducts(client, tenantConfig, submissionReq.items, {
        resolvedArtwork: ctx.resolvedArtwork || null,
        includeImages: true,
        rejectStatus: 'return_rejection'
      });
      if (!cp.ok) {
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId: submissionReq.submissionId,
          status: 'rejected',
          externalOrders: [],
          rejectionCode: cp.mapped.code,
          rejectionMessage: cp.mapped.message
        };
      }

      const submitPayload = mapBasketPayloadToWhcc({
        req: submissionReq,
        configuredProductIds: cp.configuredProductIds
      });
      const idempotencyKey = ctx.idempotencyKey
        ? normalizeWhccIdempotencyKey(ctx.idempotencyKey)
        : undefined;
      const res = await client.createSubmission(submitPayload, { idempotencyKey });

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
        const mapped = handleAuthOrError(res, tenantConfig.mode, tenantConfig.apiKey);
        throw new ConnectorError(mapped.message, 502, mapped.code);
      }

      return mapWhccSubmissionToCreateResponse(res.json, {
        mode: tenantConfig.mode,
        submissionId: submissionReq.submissionId,
        apiKey: tenantConfig.apiKey
      });
    },

    async getSubmission(tenantConfig, submissionId) {
      const client = buildClient(tenantConfig);
      const submission = await findSubmissionByReference(
        client,
        submissionId,
        tenantConfig.mode,
        tenantConfig.apiKey
      );
      if (!submission) {
        return null;
      }
      const orderDetailsById = await fetchOrderDetails(client, submission);
      return mapWhccSubmissionToStatusResponse(submission, {
        mode: tenantConfig.mode,
        submissionId,
        orderDetailsById,
        nowIso: new Date(nowFn()).toISOString(),
        apiKey: tenantConfig.apiKey
      });
    },

    /**
     * Two-step WHCC `2026-10` cancellation:
     * 1) `POST /v1/fulfillment/orders/{id}/cancel-actions` checks `cancelEligibility`
     *    and mints a 300s single-use `cancelToken`.
     * 2) `POST /v1/fulfillment/orders/{id}/cancellation` redeems `{ cancelToken }`.
     */
    async cancelSubmission(tenantConfig, submissionId) {
      const client = buildClient(tenantConfig);
      const submission = await findSubmissionByReference(
        client,
        submissionId,
        tenantConfig.mode,
        tenantConfig.apiKey
      );
      if (!submission) {
        throw new NotFoundError(`Submission "${submissionId}" was not found`);
      }

      const subStatus = String(submission.status || '').toLowerCase();
      const orders = Array.isArray(submission.orders) ? submission.orders : [];
      if (subStatus === 'canceled' || subStatus === 'cancelled') {
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'cancelled',
          affectedExternalOrders: orders.map((o) => String(o.id)).filter(Boolean)
        };
      }
      if (orders.length === 0) {
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'refused',
          reason: 'WHCC has not assigned fulfillment order(s) to this submission yet',
          affectedExternalOrders: []
        };
      }

      const cancelledIds = [];
      const pendingIds = [];
      const refusedReasons = [];

      for (const order of orders) {
        const orderId = String(order?.id || '');
        if (!orderId) continue;

        const actionRes = await client.mintCancelAction(orderId);
        if (actionRes.status === 401 || actionRes.status === 403) {
          throw new UnauthorizedError(
            `WHCC authentication failed for LAB_MODE=${tenantConfig.mode}`,
            'INVALID_API_KEY'
          );
        }
        if (actionRes.status === 400 || actionRes.status === 409 || actionRes.status === 422) {
          const mapped = mapWhccError(actionRes.status, actionRes.json, {
            fallbackCode: 'CANCEL_REFUSED',
            fallbackText: actionRes.text,
            apiKey: tenantConfig.apiKey
          });
          refusedReasons.push(mapped.message);
          continue;
        }
        if (!actionRes.ok) {
          const mapped = handleAuthOrError(actionRes, tenantConfig.mode, tenantConfig.apiKey);
          throw new ConnectorError(mapped.message, 502, mapped.code);
        }

        const eligibility = actionRes.json?.cancelEligibility;
        const cancelToken = actionRes.json?.token;
        if (!eligibility?.eligible || !cancelToken) {
          refusedReasons.push(
            eligibility?.reason
              ? `Order ${orderId} cannot be cancelled (${eligibility.reason})`
              : `Order ${orderId} is not eligible for cancellation`
          );
          continue;
        }

        const cancelRes = await client.cancelOrder(orderId, cancelToken);
        if (cancelRes.status === 401 || cancelRes.status === 403) {
          throw new UnauthorizedError(
            `WHCC authentication failed for LAB_MODE=${tenantConfig.mode}`,
            'INVALID_API_KEY'
          );
        }
        if (cancelRes.status === 400 || cancelRes.status === 409 || cancelRes.status === 422) {
          const mapped = mapWhccError(cancelRes.status, cancelRes.json, {
            fallbackCode: 'CANCEL_REFUSED',
            fallbackText: cancelRes.text,
            apiKey: tenantConfig.apiKey
          });
          refusedReasons.push(mapped.message);
          continue;
        }
        if (!cancelRes.ok) {
          const mapped = handleAuthOrError(cancelRes, tenantConfig.mode, tenantConfig.apiKey);
          throw new ConnectorError(mapped.message, 502, mapped.code);
        }

        const outcome = String(cancelRes.json?.outcome || '').toLowerCase();
        if (outcome.includes('cancel') && !outcome.includes('pending') && !outcome.includes('request')) {
          cancelledIds.push(orderId);
        } else {
          pendingIds.push(orderId);
        }
      }

      if (cancelledIds.length === 0 && pendingIds.length === 0) {
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'refused',
          reason: (refusedReasons.join('; ') || 'Cancellation refused by WHCC').slice(0, 500),
          affectedExternalOrders: []
        };
      }

      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenantConfig.mode,
        submissionId,
        status: pendingIds.length > 0 ? 'cancel_pending' : 'cancelled',
        affectedExternalOrders: [...cancelledIds, ...pendingIds]
      };
    },

    /**
     * Zero-trust WHCC `2026-10` inbound webhook verification:
     * Ignores status fields inside the inbound callback body, extracts `submissionId`
     * (or `orderId` -> `GET /v1/fulfillment/orders/{id}`), fetches authoritative state,
     * verifies `reference` is a PicPeak submission UUID, and emits `WebhookEventEnvelope[]`.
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

      const client = buildClient(tenantConfig);
      const submissionRef =
        (typeof event.submissionId === 'string' && event.submissionId.trim()) ||
        (typeof event.data?.submissionId === 'string' && event.data.submissionId.trim()) ||
        null;
      const orderId =
        (typeof event.orderId === 'string' && event.orderId.trim()) ||
        (typeof event.data?.orderId === 'string' && event.data.orderId.trim()) ||
        null;

      if (!submissionRef && !orderId) {
        throw new ValidationError('Inbound WHCC webhook missing submissionId or orderId');
      }

      let submission = null;
      let orderDetailsById = new Map();

      if (submissionRef) {
        const subRes = await client.getSubmissionById(submissionRef);
        if (subRes.status === 404) return [];
        if (!subRes.ok) {
          const mapped = handleAuthOrError(subRes, tenantConfig.mode, tenantConfig.apiKey);
          throw new ConnectorError(mapped.message, 502, mapped.code);
        }
        submission = subRes.json;
        orderDetailsById = await fetchOrderDetails(client, submission);
      } else {
        const orderRes = await client.getOrderById(orderId);
        if (orderRes.status === 404) return [];
        if (!orderRes.ok) {
          const mapped = handleAuthOrError(orderRes, tenantConfig.mode, tenantConfig.apiKey);
          throw new ConnectorError(mapped.message, 502, mapped.code);
        }
        const order = orderRes.json?.order || orderRes.json;
        if (typeof order?.reference !== 'string' || !UUID_RE.test(order.reference)) {
          return [];
        }
        orderDetailsById.set(String(order.id || orderId), order);
        submission = {
          id: order.entry || order.id || orderId,
          reference: order.reference,
          status: order.status || 'placed',
          updatedAt: order.statusAt || order.createdAt,
          orders: [order],
          items: []
        };
      }

      const picpeakSubmissionId = submission?.reference;
      if (typeof picpeakSubmissionId !== 'string' || !UUID_RE.test(picpeakSubmissionId)) {
        return [];
      }

      const statusResponse = mapWhccSubmissionToStatusResponse(submission, {
        mode: tenantConfig.mode,
        submissionId: picpeakSubmissionId,
        orderDetailsById,
        nowIso: new Date(nowFn()).toISOString(),
        apiKey: tenantConfig.apiKey
      });

      const eventId = typeof event.id === 'string' && event.id.trim()
        ? event.id.trim()
        : (typeof event.eventId === 'string' && event.eventId.trim() ? event.eventId.trim() : undefined);
      const occurredAt = typeof event.timestamp === 'string' && Number.isFinite(Date.parse(event.timestamp))
        ? new Date(Date.parse(event.timestamp)).toISOString()
        : undefined;

      const envelope = buildWebhookEnvelope({
        tenantConfig,
        submissionId: picpeakSubmissionId,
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
 * Fetches recent WHCC submissions for the optional NAT-friendly status poller.
 * Only returns submissions whose `reference` is a valid PicPeak submission UUID.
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
  const res = await client.listSubmissions({ limit: options.limit ?? 100 });
  if (!res.ok) {
    const mapped = mapWhccError(res.status, res.json, {
      fallbackCode: 'WHCC_ERROR',
      fallbackText: res.text,
      apiKey: tenantConfig.apiKey
    });
    throw new ConnectorError(`WHCC status poll failed: ${mapped.message}`, 502, mapped.code);
  }
  const submissions = Array.isArray(res.json?.submissions) ? res.json.submissions : [];
  const nowIso = new Date((options.now || (() => Date.now()))()).toISOString();
  const statuses = [];
  for (const sub of submissions) {
    if (typeof sub?.reference !== 'string' || !UUID_RE.test(sub.reference)) {
      continue;
    }
    statuses.push(
      mapWhccSubmissionToStatusResponse(sub, {
        mode: tenantConfig.mode,
        submissionId: sub.reference,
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
  WHCC_API_VERSION,
  createWhccAdapter,
  listWhccSubmissionStatuses,
  whccAdapter
};
