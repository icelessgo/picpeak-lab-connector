'use strict';

const { ConfigurationError } = require('../contract/errors');
const { MODES, UUID_RE } = require('../contract/schema');
const { timingSafeEqualStr } = require('../contract/hmac');
const { validateOverrideUrl } = require('../adapters/prodigi/client');
const { validateWhccOverrideUrl } = require('../adapters/whcc/client');

const SUPPORTED_PROVIDERS = Object.freeze(['prodigi', 'whcc']);
const SUPPORTED_ARTWORK_MODES = Object.freeze(['direct', 'proxy']);
const DEFAULT_TENANT_ID = 'default';
const DEFAULT_POLL_INTERVAL_SECONDS = 0;

function readOptionalString(env, key) {
  const raw = env[key];
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateOptionalUrl(value, key, { httpsOnly = false } = {}) {
  if (value === null) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigurationError(`${key} must be a valid HTTP(S) URL`);
  }
  const allowed = httpsOnly ? ['https:'] : ['http:', 'https:'];
  if (!allowed.includes(parsed.protocol)) {
    throw new ConfigurationError(`${key} must use ${allowed.join(' or ')}`);
  }
  if (parsed.username || parsed.password) {
    throw new ConfigurationError(`${key} must not contain embedded credentials`);
  }
  return value.replace(/\/+$/, '');
}

function parsePollIntervalSeconds(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_POLL_INTERVAL_SECONDS;
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new ConfigurationError('POLL_INTERVAL_SECONDS must be a non-negative integer');
  }
  const value = Number(str);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConfigurationError('POLL_INTERVAL_SECONDS must be a non-negative integer');
  }
  return value;
}

function readProviderApiKey(env, provider) {
  if (provider === 'prodigi') {
    return readOptionalString(env, 'PRODIGI_API_KEY') || readOptionalString(env, 'LAB_API_KEY') || '';
  }
  if (provider === 'whcc') {
    return readOptionalString(env, 'WHCC_API_KEY') || readOptionalString(env, 'LAB_API_KEY') || '';
  }
  return readOptionalString(env, 'LAB_API_KEY') || '';
}

/**
 * Builds the single Tier-1 `TenantConfig` from environment variables.
 * This is the only place in the tenant/adapter flow that inspects `process.env`.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {import('./types').TenantConfig}
 */
function loadSingleTenantConfig(env = process.env) {
  const tenantId = readOptionalString(env, 'TENANT_ID') || DEFAULT_TENANT_ID;
  const provider = readOptionalString(env, 'LAB_PROVIDER') || 'prodigi';
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    throw new ConfigurationError(
      `LAB_PROVIDER must be one of: ${SUPPORTED_PROVIDERS.join(', ')}`
    );
  }

  const mode = readOptionalString(env, 'LAB_MODE');
  if (!mode || !MODES.includes(mode)) {
    throw new ConfigurationError(`LAB_MODE must be one of: ${MODES.join(', ')}`);
  }

  const outboundSecret = readOptionalString(env, 'OUTBOUND_SECRET');
  if (!outboundSecret) {
    throw new ConfigurationError('OUTBOUND_SECRET is required');
  }

  const webhookSecret = readOptionalString(env, 'WEBHOOK_SECRET');
  if (!webhookSecret) {
    throw new ConfigurationError('WEBHOOK_SECRET is required');
  }

  if (timingSafeEqualStr(outboundSecret, webhookSecret)) {
    throw new ConfigurationError('OUTBOUND_SECRET and WEBHOOK_SECRET must be distinct values');
  }

  const artworkMode = readOptionalString(env, 'ARTWORK_MODE') || 'direct';
  if (!SUPPORTED_ARTWORK_MODES.includes(artworkMode)) {
    throw new ConfigurationError(
      `ARTWORK_MODE must be one of: ${SUPPORTED_ARTWORK_MODES.join(', ')}`
    );
  }

  const connectionId = readOptionalString(env, 'PICPEAK_CONNECTION_ID');
  if (connectionId !== null && !UUID_RE.test(connectionId)) {
    throw new ConfigurationError('PICPEAK_CONNECTION_ID must be a lowercase UUID');
  }

  const publicBaseUrl = validateOptionalUrl(
    readOptionalString(env, 'PUBLIC_BASE_URL'),
    'PUBLIC_BASE_URL',
    { httpsOnly: mode === 'live' }
  );

  // Both prodigi and whcc adapters currently rely on /artwork-proxy/:grantId in proxy mode,
  // so fail fast if PUBLIC_BASE_URL is missing (S3/R2 staging is deferred).
  if ((provider === 'prodigi' || provider === 'whcc') && artworkMode === 'proxy' && !publicBaseUrl) {
    throw new ConfigurationError(
      `ARTWORK_MODE=proxy with LAB_PROVIDER=${provider} requires PUBLIC_BASE_URL for zero-disk on-demand streaming`
    );
  }

  const picpeakWebhookUrl = validateOptionalUrl(
    readOptionalString(env, 'PICPEAK_WEBHOOK_URL'),
    'PICPEAK_WEBHOOK_URL'
  );

  const rawApiBaseUrlOverride = readOptionalString(env, 'API_BASE_URL_OVERRIDE');
  const apiBaseUrlOverride = rawApiBaseUrlOverride
    ? (provider === 'whcc'
        ? validateWhccOverrideUrl(rawApiBaseUrlOverride, {
            mode,
            label: 'API_BASE_URL_OVERRIDE'
          })
        : validateOverrideUrl(rawApiBaseUrlOverride, {
            mode: provider === 'prodigi' ? mode : null,
            label: 'API_BASE_URL_OVERRIDE'
          }))
    : null;

  const labWebhookToken = readOptionalString(env, 'LAB_WEBHOOK_TOKEN');
  if (labWebhookToken !== null && !/^[A-Za-z0-9_-]{16,128}$/.test(labWebhookToken)) {
    throw new ConfigurationError(
      'LAB_WEBHOOK_TOKEN must be 16-128 URL-safe characters (letters, digits, "-", "_")'
    );
  }
  if (
    labWebhookToken !== null &&
    (timingSafeEqualStr(labWebhookToken, outboundSecret) ||
      timingSafeEqualStr(labWebhookToken, webhookSecret))
  ) {
    throw new ConfigurationError(
      'LAB_WEBHOOK_TOKEN must be distinct from OUTBOUND_SECRET and WEBHOOK_SECRET'
    );
  }
  const pollIntervalSeconds = parsePollIntervalSeconds(env.POLL_INTERVAL_SECONDS);

  if (pollIntervalSeconds > 0 && (!picpeakWebhookUrl || !connectionId)) {
    throw new ConfigurationError(
      'POLL_INTERVAL_SECONDS > 0 requires PICPEAK_WEBHOOK_URL and PICPEAK_CONNECTION_ID'
    );
  }

  const apiKey = readProviderApiKey(env, provider);

  return Object.freeze({
    tenantId,
    connectionId,
    provider,
    mode,
    apiKey,
    outboundSecret,
    webhookSecret,
    artworkMode,
    picpeakWebhookUrl,
    labWebhookToken,
    publicBaseUrl,
    apiBaseUrlOverride,
    pollIntervalSeconds
  });
}

/**
 * Returns a log-safe copy of `TenantConfig` with all secret values redacted.
 *
 * @param {import('./types').TenantConfig} tenant
 */
function redactTenantConfig(tenant) {
  return {
    tenantId: tenant.tenantId,
    connectionId: tenant.connectionId,
    provider: tenant.provider,
    mode: tenant.mode,
    apiKey: tenant.apiKey ? '[REDACTED]' : '[UNSET]',
    outboundSecret: tenant.outboundSecret ? '[REDACTED]' : '[UNSET]',
    webhookSecret: tenant.webhookSecret ? '[REDACTED]' : '[UNSET]',
    artworkMode: tenant.artworkMode,
    picpeakWebhookUrl: tenant.picpeakWebhookUrl,
    labWebhookToken: tenant.labWebhookToken ? '[REDACTED]' : '[UNSET]',
    publicBaseUrl: tenant.publicBaseUrl,
    apiBaseUrlOverride: tenant.apiBaseUrlOverride,
    pollIntervalSeconds: tenant.pollIntervalSeconds
  };
}

/**
 * Creates a Tier-1 singleton resolver backed by `loadSingleTenantConfig`.
 *
 * @param {import('./types').TenantConfig} tenantConfig
 * @returns {import('./types').TenantResolver}
 */
function createSingleTenantShim(tenantConfig) {
  if (!tenantConfig || typeof tenantConfig !== 'object') {
    throw new ConfigurationError('tenantConfig object is required');
  }
  const frozen = Object.freeze({ ...tenantConfig });
  return {
    resolve() {
      return frozen;
    }
  };
}

module.exports = {
  SUPPORTED_PROVIDERS,
  SUPPORTED_ARTWORK_MODES,
  DEFAULT_TENANT_ID,
  DEFAULT_POLL_INTERVAL_SECONDS,
  loadSingleTenantConfig,
  redactTenantConfig,
  createSingleTenantShim
};
