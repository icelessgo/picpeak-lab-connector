'use strict';

const {
  ConnectorError,
  UnauthorizedError,
  NotFoundError,
  MethodNotAllowedError
} = require('../contract/errors');
const { timingSafeEqualStr } = require('../contract/hmac');

const LAB_WEBHOOK_RE = /^\/webhooks\/([^/]+)\/([^/]+)$/;

/**
 * Inbound lab webhook route (`POST /webhooks/:provider/:labWebhookToken`).
 * Authenticates the path token in constant time (`timingSafeEqual`), asks the
 * adapter to perform zero-trust authoritative verification (`parseAndVerifyInboundWebhook`),
 * and relays signed `WebhookEventEnvelope`s to PicPeak via `webhookRelay`.
 *
 * @param {{
 *   resolveTenant: (req: import('node:http').IncomingMessage) => Promise<import('../tenants/types').TenantConfig>,
 *   adapterRegistry: { getAdapter: (provider: string) => import('../tenants/types').AdapterInterface },
 *   webhookRelay: ReturnType<typeof import('../core/webhookRelay').createWebhookRelay>
 * }} deps
 */
function createLabWebhooksHandler({ resolveTenant, adapterRegistry, webhookRelay }) {
  return async function handleLabWebhook(req, pathname, rawBody) {
    const match = LAB_WEBHOOK_RE.exec(pathname);
    if (!match) {
      return null;
    }

    const method = (req.method || 'POST').toUpperCase();
    if (method !== 'POST') {
      throw new MethodNotAllowedError('POST required for /webhooks/:provider/:token');
    }

    const provider = match[1].toLowerCase();
    const token = match[2];

    const tenant = await resolveTenant(req);
    if (tenant.provider !== provider) {
      throw new NotFoundError(`Webhook route not found for provider "${provider}"`);
    }
    if (!tenant.labWebhookToken) {
      throw new ConnectorError(
        'Inbound lab webhook token is not configured',
        503,
        'WEBHOOK_NOT_CONFIGURED'
      );
    }
    if (!timingSafeEqualStr(token, tenant.labWebhookToken)) {
      throw new UnauthorizedError('Invalid inbound lab webhook token', 'INVALID_WEBHOOK_TOKEN');
    }

    const adapter = adapterRegistry.getAdapter(tenant.provider);
    const envelopes = await adapter.parseAndVerifyInboundWebhook(tenant, {
      rawBody,
      headers: req.headers,
      method
    });

    if (!Array.isArray(envelopes) || envelopes.length === 0) {
      return { statusCode: 200, body: { ok: true, relayed: 0 } };
    }

    if (!tenant.picpeakWebhookUrl) {
      return { statusCode: 200, body: { ok: true, relayed: 0, skipped: true } };
    }

    let relayed = 0;
    for (const envelope of envelopes) {
      const delivery = await webhookRelay.deliverWebhookEvent({ tenantConfig: tenant, envelope });
      if (!delivery.ok) {
        throw new ConnectorError(
          `Failed to relay webhook event to PicPeak: ${delivery.error}`,
          delivery.retryable === false ? 422 : 502,
          'WEBHOOK_RELAY_FAILED'
        );
      }
      relayed += 1;
    }

    return { statusCode: 200, body: { ok: true, relayed } };
  };
}

module.exports = {
  LAB_WEBHOOK_RE,
  createLabWebhooksHandler
};
