'use strict';

const {
  ConnectorError,
  ModeMismatchError,
  UnauthorizedError,
  NotFoundError,
  NotImplementedError
} = require('../../contract/errors');
const {
  CONTRACT_VERSION,
  ADDRESS_FIELDS,
  WEBHOOK_EVENT_TYPES
} = require('../../contract/schema');
const { assertAdapterInterface } = require('../base');
const {
  PRODIGI_BASE_URLS,
  PRODIGI_ENV_LABELS,
  getOppositeMode,
  resolveProdigiBaseUrl,
  createProdigiClient
} = require('./client');
const {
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
 * Creates a Prodigi v4 adapter implementing `AdapterInterface`.
 * Never reads `process.env`; all configuration arrives via `tenantConfig`.
 *
 * @param {{
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 *   maxResponseBytes?: number,
 *   oppositeBaseUrlOverride?: string|null,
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
    const orders = Array.isArray(res.json?.orders) ? res.json.orders : [];
    if (orders.length === 0) {
      return null;
    }
    const exact = orders.find((o) => o && o.merchantReference === submissionId);
    return exact || null;
  }

  const adapter = {
    provider: 'prodigi',

    /**
     * Read-only probe verifying `tenantConfig.apiKey` belongs to `tenantConfig.mode`.
     * On 401/403, probes the opposite Prodigi environment so a live key configured
     * under `LAB_MODE=test` (or vice versa) aborts startup with `MODE_MISMATCH`.
     */
    async verifyModeAndAuth(tenantConfig, probeOptions = {}) {
      const client = buildClient(tenantConfig);
      const res = await client.listOrders({ top: 1 });
      if (res.ok) {
        return { ok: true, mode: tenantConfig.mode, baseUrl: client.baseUrl };
      }

      if (res.status === 401 || res.status === 403) {
        const oppositeMode = getOppositeMode(tenantConfig.mode);
        const oppositeOverride =
          probeOptions.oppositeBaseUrl ?? options.oppositeBaseUrlOverride ?? null;

        // Avoid hitting real Prodigi endpoints when testing against a local mock override
        // unless an explicit opposite mock URL was supplied.
        const shouldProbeOpposite = !tenantConfig.apiBaseUrlOverride || Boolean(oppositeOverride);
        if (shouldProbeOpposite) {
          const oppositeUrl = resolveProdigiBaseUrl(oppositeMode, oppositeOverride);
          const oppositeClient = buildClient(
            { ...tenantConfig, mode: oppositeMode },
            oppositeUrl
          );
          try {
            const oppositeRes = await oppositeClient.listOrders({ top: 1 });
            if (oppositeRes.ok) {
              const host = new URL(oppositeUrl).host;
              const label = PRODIGI_ENV_LABELS[oppositeMode];
              throw new ModeMismatchError(
                `FATAL: LAB_MODE=${tenantConfig.mode} was configured, but PRODIGI_API_KEY authenticated against Prodigi ${label} (${host}). Refusing to start.`,
                { expectedMode: tenantConfig.mode, authenticatedMode: oppositeMode }
              );
            }
          } catch (err) {
            if (err instanceof ModeMismatchError) {
              throw err;
            }
            // Fall through to INVALID_API_KEY if opposite probe cannot confirm key belongs there.
          }
        }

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
        `Prodigi startup probe failed (HTTP ${res.status}): ${mapped.message}`,
        502,
        mapped.code
      );
    },

    async getCapabilities(tenantConfig) {
      return {
        contractVersion: CONTRACT_VERSION,
        mode: tenantConfig.mode,
        providerLabel: 'Prodigi',
        connectorVersion: '0.2.0',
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
      const prodigiPayload = mapQuoteRequestToProdigi(quoteReq);
      const res = await client.createQuote(prodigiPayload);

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
      const prodigiPayload = mapSubmissionRequestToProdigi(submissionReq, {
        idempotencyKey: ctx.idempotencyKey,
        resolvedArtwork: ctx.resolvedArtwork || null
      });
      const res = await client.createOrder(prodigiPayload);

      if (res.status === 401 || res.status === 403) {
        throw new UnauthorizedError(
          `Prodigi authentication failed for LAB_MODE=${tenantConfig.mode}`,
          'INVALID_API_KEY'
        );
      }

      // Deterministic Prodigi validation errors become 422 SubmissionResponse { status: 'rejected' }.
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

      const order = res.json?.order || res.json;
      return mapProdigiOrderToSubmissionResponse(order, {
        mode: tenantConfig.mode,
        submissionId: submissionReq.submissionId,
        outcome: res.json?.outcome || null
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
        nowIso: new Date(nowFn()).toISOString()
      });
    },

    async cancelSubmission(tenantConfig, submissionId) {
      const client = buildClient(tenantConfig);
      const order = await findOrderByMerchantReference(client, submissionId, tenantConfig.apiKey);
      if (!order || !order.id) {
        throw new NotFoundError(`Submission "${submissionId}" was not found`);
      }

      const stageLower = String(order.status?.stage || '').toLowerCase();
      if (stageLower === 'cancelled') {
        return {
          contractVersion: CONTRACT_VERSION,
          mode: tenantConfig.mode,
          submissionId,
          status: 'cancelled',
          affectedExternalOrders: [String(order.id)]
        };
      }

      const cancelAvailability = String(order.actions?.cancel?.isAvailable || '').toLowerCase();
      const hasShipments = Array.isArray(order.shipments) && order.shipments.length > 0;
      if (cancelAvailability === 'no' || stageLower === 'complete' || hasShipments) {
        const reason =
          stageLower === 'complete' || hasShipments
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

      const updatedOrder = res.json?.order || null;
      const updatedStage = String(updatedOrder?.status?.stage || '').toLowerCase();
      const outcomeLower = String(res.json?.outcome || '').toLowerCase();
      const status =
        updatedStage === 'cancelled' || outcomeLower === 'cancelled' || outcomeLower === 'canceled'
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

    async parseAndVerifyInboundWebhook() {
      throw new NotImplementedError(
        'prodigi.parseAndVerifyInboundWebhook: Inbound webhook relay is scheduled for Milestone 3',
        'NOT_IMPLEMENTED',
        { provider: 'prodigi', method: 'parseAndVerifyInboundWebhook' }
      );
    }
  };

  return assertAdapterInterface(adapter);
}

const prodigiAdapter = createProdigiAdapter();

module.exports = {
  PRODIGI_BASE_URLS,
  createProdigiAdapter,
  prodigiAdapter
};
