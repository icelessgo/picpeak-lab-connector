'use strict';

/**
 * @typedef {'prodigi'|'whcc'} LabProvider
 * @typedef {'test'|'live'} LabMode
 * @typedef {'direct'|'proxy'} ArtworkMode
 */

/**
 * Normalized per-request tenant configuration passed into every adapter method.
 * Adapters MUST NOT read `process.env`; they read exclusively from `TenantConfig`.
 *
 * @typedef {Object} TenantConfig
 * @property {string} tenantId
 * @property {string|null} connectionId         PicPeak connection UUID (required for WebhookEventEnvelope)
 * @property {LabProvider} provider
 * @property {LabMode} mode
 * @property {string} apiKey                    Provider API key (never logged)
 * @property {string} outboundSecret            PicPeak -> Connector HMAC secret (never logged)
 * @property {string} webhookSecret             Connector -> PicPeak HMAC secret (never logged)
 * @property {ArtworkMode} artworkMode
 * @property {string|null} picpeakWebhookUrl
 * @property {string|null} labWebhookToken      Unguessable token for inbound lab callbacks (never logged)
 * @property {string|null} publicBaseUrl        Required for inbound lab webhooks or URL-pull artwork proxy
 * @property {string|null} apiBaseUrlOverride   For mock-lab tests only
 * @property {number} pollIntervalSeconds       Defaults to 0 (disabled; PicPeak polls via reconcile)
 */

/**
 * Context passed into `adapter.createSubmission`.
 *
 * @typedef {Object} SubmissionContext
 * @property {string} idempotencyKey
 * @property {Array<Object>|null} resolvedArtwork
 */

/**
 * Contract implemented by every print-lab provider adapter.
 * Every method receives `(tenantConfig, ...)` as its first argument.
 *
 * @typedef {Object} AdapterInterface
 * @property {string} provider
 * @property {(tenantConfig: TenantConfig) => Promise<Object>} verifyModeAndAuth
 * @property {(tenantConfig: TenantConfig) => Promise<Object>} getCapabilities
 * @property {(tenantConfig: TenantConfig, quoteReq: Object) => Promise<Object>} createQuote
 * @property {(tenantConfig: TenantConfig, submissionReq: Object, ctx: SubmissionContext) => Promise<Object>} createSubmission
 * @property {(tenantConfig: TenantConfig, submissionId: string) => Promise<Object|null>} getSubmission
 * @property {(tenantConfig: TenantConfig, submissionId: string, cancelReq: Object) => Promise<Object>} cancelSubmission
 * @property {(tenantConfig: TenantConfig, req: Object) => Promise<Array<Object>>} parseAndVerifyInboundWebhook
 */

/**
 * @typedef {Object} TenantResolver
 * @property {(req: import('node:http').IncomingMessage) => Promise<TenantConfig>|TenantConfig} resolve
 */

module.exports = {};
