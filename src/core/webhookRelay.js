'use strict';

const crypto = require('node:crypto');
const { ConfigurationError, ConnectorError } = require('../contract/errors');
const { CONTRACT_VERSION, SIGNATURE_HEADER, validateWebhookEvent } = require('../contract/schema');
const { signConnectorPayload } = require('../contract/hmac');
const { canonicalizeJson } = require('./idempotencyCache');
const { redactSecret } = require('../adapters/shared/httpClient');

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 200;
const DEFAULT_TIMEOUT_MS = 10_000;

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function computeSubmissionFingerprint(statusResponse) {
  return sha256Hex(
    canonicalizeJson({
      status: statusResponse.status,
      externalOrders: statusResponse.externalOrders || [],
      shipments: statusResponse.shipments || [],
      rawProviderStatus: statusResponse.rawProviderStatus || ''
    })
  );
}

function deriveWebhookEventType(statusResponse, { isNewShipment = false } = {}) {
  switch (statusResponse?.status) {
    case 'cancelled':
      return 'cancellation.confirmed';
    case 'rejected':
      return 'submission.rejected';
    case 'dispatched':
    case 'partially_dispatched':
      if (Array.isArray(statusResponse.shipments) && statusResponse.shipments.length > 0) {
        return isNewShipment ? 'shipment.created' : 'shipment.updated';
      }
      return 'order.updated';
    case 'accepted':
      return 'submission.accepted';
    default:
      return 'order.updated';
  }
}

/**
 * Translates an authoritative `SubmissionStatusResponse` into a strict
 * `WebhookEventEnvelope` validated against `print-lab-connector/v1`.
 */
function buildWebhookEnvelope({
  tenantConfig,
  submissionId,
  eventId,
  statusResponse,
  type = null,
  occurredAt = null,
  reason = null
}) {
  if (!tenantConfig.connectionId) {
    throw new ConfigurationError(
      'PICPEAK_CONNECTION_ID is required to build a WebhookEventEnvelope'
    );
  }
  const rawProviderStatus = String(statusResponse.rawProviderStatus || statusResponse.status || 'updated').slice(0, 200);
  const ts = occurredAt || statusResponse.updatedAt || new Date().toISOString();
  const resolvedType = type || deriveWebhookEventType(statusResponse);
  const resolvedEventId = eventId
    ? String(eventId).slice(0, 128)
    : `evt-${sha256Hex(`${submissionId}:${resolvedType}:${rawProviderStatus}:${computeSubmissionFingerprint(statusResponse)}`).slice(0, 32)}`;

  const envelope = {
    contractVersion: CONTRACT_VERSION,
    eventId: resolvedEventId,
    occurredAt: ts,
    mode: tenantConfig.mode,
    connectionId: tenantConfig.connectionId,
    submissionId,
    type: resolvedType,
    rawProviderStatus
  };

  if (Array.isArray(statusResponse.externalOrders) && statusResponse.externalOrders.length > 0) {
    envelope.externalOrders = statusResponse.externalOrders;
  }
  if (Array.isArray(statusResponse.shipments) && statusResponse.shipments.length > 0) {
    envelope.shipments = statusResponse.shipments;
  }
  if (reason) {
    envelope.reason = String(reason).slice(0, 500);
  }

  return validateWebhookEvent(envelope);
}

/**
 * Creates a webhook relay that signs `WebhookEventEnvelope`s with `tenantConfig.webhookSecret`
 * and POSTs them to `tenantConfig.picpeakWebhookUrl` with bounded exponential backoff retry
 * on 5xx, 429, or network errors.
 *
 * @param {{
 *   fetchImpl?: typeof globalThis.fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 *   maxAttempts?: number,
 *   baseDelayMs?: number,
 *   timeoutMs?: number
 * }} [defaults]
 */
function createWebhookRelay(defaults = {}) {
  const fetchImpl = defaults.fetchImpl || globalThis.fetch;
  const sleepImpl = defaults.sleepImpl || defaultSleep;
  const defaultMaxAttempts = defaults.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const defaultBaseDelayMs = defaults.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const defaultTimeoutMs = defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function deliverWebhookEvent({
    tenantConfig,
    envelope,
    maxAttempts = defaultMaxAttempts,
    baseDelayMs = defaultBaseDelayMs,
    timeoutMs = defaultTimeoutMs
  }) {
    if (!tenantConfig.picpeakWebhookUrl) {
      return { ok: true, skipped: true, attempts: 0 };
    }
    if (!tenantConfig.connectionId) {
      throw new ConfigurationError('PICPEAK_CONNECTION_ID is required for webhook delivery');
    }

    const validated = validateWebhookEvent(envelope);
    if (validated.connectionId !== tenantConfig.connectionId || validated.mode !== tenantConfig.mode) {
      throw new ConfigurationError(
        'WebhookEventEnvelope connectionId/mode does not match active TenantConfig'
      );
    }

    const rawBody = JSON.stringify(validated);
    const boundedAttempts = Math.max(1, Math.min(5, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS));
    let lastStatus = null;
    let lastError = null;

    for (let attempt = 1; attempt <= boundedAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new ConnectorError('PicPeak webhook delivery timed out', 504, 'WEBHOOK_TIMEOUT'));
      }, Math.max(250, Math.min(30_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)));
      if (typeof timer.unref === 'function') timer.unref();

      try {
        const signature = signConnectorPayload(rawBody, tenantConfig.webhookSecret);
        const res = await fetchImpl(tenantConfig.picpeakWebhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [SIGNATURE_HEADER]: signature
          },
          body: rawBody,
          redirect: 'manual',
          signal: controller.signal
        });
        await res.body?.cancel?.().catch(() => {});
        lastStatus = res.status;

        if (res.status >= 200 && res.status < 300) {
          return { ok: true, status: res.status, attempts: attempt };
        }

        // Disallowed redirects are non-retryable configuration/proxy issues.
        if (res.status >= 300 && res.status < 400) {
          return {
            ok: false,
            retryable: false,
            status: res.status,
            attempts: attempt,
            error: `PicPeak webhook returned disallowed redirect (HTTP ${res.status})`
          };
        }

        // Non-429 4xx responses are deterministic rejections — do not retry.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          return {
            ok: false,
            retryable: false,
            status: res.status,
            attempts: attempt,
            error: `PicPeak webhook rejected with HTTP ${res.status}`
          };
        }

        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastStatus = null;
        lastError = redactSecret(err?.message || 'Network failure', tenantConfig.webhookSecret);
      } finally {
        clearTimeout(timer);
      }

      if (attempt < boundedAttempts) {
        const delayMs = baseDelayMs * (2 ** (attempt - 1));
        if (delayMs > 0) {
          await sleepImpl(delayMs);
        }
      }
    }

    return {
      ok: false,
      retryable: true,
      status: lastStatus,
      attempts: boundedAttempts,
      error: lastError || 'Webhook delivery failed'
    };
  }

  return {
    deliverWebhookEvent
  };
}

module.exports = {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_TIMEOUT_MS,
  computeSubmissionFingerprint,
  deriveWebhookEventType,
  buildWebhookEnvelope,
  createWebhookRelay
};
