'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadSingleTenantConfig,
  redactTenantConfig,
  DEFAULT_POLL_INTERVAL_SECONDS
} = require('../../src/tenants/singleTenantShim');
const { createTenantResolver } = require('../../src/tenants/resolver');
const { createResolveTenantMiddleware } = require('../../src/middleware/resolveTenant');
const { assertAdapterInterface, createNotImplementedAdapter, NotImplementedError } = require('../../src/adapters/base');
const { createAdapterRegistry } = require('../../src/adapters/registry');
const { whccAdapter } = require('../../src/adapters/whcc');
const { ConfigurationError } = require('../../src/contract/errors');

function baseEnv(overrides = {}) {
  return {
    LAB_PROVIDER: 'prodigi',
    LAB_MODE: 'test',
    OUTBOUND_SECRET: 'outbound-secret-0123456789abcdef',
    WEBHOOK_SECRET: 'webhook-secret-fedcba9876543210',
    PRODIGI_API_KEY: 'sandbox-key-123',
    ...overrides
  };
}

test('singleTenantShim loads valid config with POLL_INTERVAL_SECONDS defaulting to 0 and redacts secrets', () => {
  const config = loadSingleTenantConfig(baseEnv());
  assert.equal(config.provider, 'prodigi');
  assert.equal(config.mode, 'test');
  assert.equal(config.artworkMode, 'direct');
  assert.equal(config.pollIntervalSeconds, 0);
  assert.equal(DEFAULT_POLL_INTERVAL_SECONDS, 0);
  assert.equal(Object.isFrozen(config), true);

  const redacted = redactTenantConfig(config);
  assert.equal(redacted.apiKey, '[REDACTED]');
  assert.equal(redacted.outboundSecret, '[REDACTED]');
  assert.equal(redacted.webhookSecret, '[REDACTED]');
  assert.equal(JSON.stringify(redacted).includes('sandbox-key-123'), false);
  assert.equal(JSON.stringify(redacted).includes('outbound-secret'), false);
});

test('singleTenantShim enforces secret separation and ARTWORK_MODE=proxy + prodigi PUBLIC_BASE_URL rule', () => {
  assert.throws(
    () => loadSingleTenantConfig(baseEnv({ WEBHOOK_SECRET: 'outbound-secret-0123456789abcdef' })),
    (err) => err instanceof ConfigurationError && /distinct/.test(err.message)
  );

  // prodigi + proxy without PUBLIC_BASE_URL must fail fast.
  assert.throws(
    () => loadSingleTenantConfig(baseEnv({ ARTWORK_MODE: 'proxy' })),
    (err) => err instanceof ConfigurationError && /PUBLIC_BASE_URL/.test(err.message)
  );

  // whcc + proxy without PUBLIC_BASE_URL must also fail fast.
  assert.throws(
    () => loadSingleTenantConfig(baseEnv({ LAB_PROVIDER: 'whcc', ARTWORK_MODE: 'proxy' })),
    (err) => err instanceof ConfigurationError && /PUBLIC_BASE_URL/.test(err.message)
  );

  // prodigi + proxy with http PUBLIC_BASE_URL allowed in test mode.
  const proxyTest = loadSingleTenantConfig(
    baseEnv({ ARTWORK_MODE: 'proxy', PUBLIC_BASE_URL: 'http://connector.local:8080/' })
  );
  assert.equal(proxyTest.publicBaseUrl, 'http://connector.local:8080');

  // prodigi + proxy in live mode requires https:// PUBLIC_BASE_URL.
  assert.throws(
    () => loadSingleTenantConfig(
      baseEnv({ LAB_MODE: 'live', ARTWORK_MODE: 'proxy', PUBLIC_BASE_URL: 'http://connector.example.com' })
    ),
    (err) => err instanceof ConfigurationError && /https:/.test(err.message)
  );

  const proxyLive = loadSingleTenantConfig(
    baseEnv({ LAB_MODE: 'live', ARTWORK_MODE: 'proxy', PUBLIC_BASE_URL: 'https://connector.example.com/' })
  );
  assert.equal(proxyLive.publicBaseUrl, 'https://connector.example.com');
});

test('singleTenantShim validates POLL_INTERVAL_SECONDS > 0 dependencies', () => {
  assert.throws(
    () => loadSingleTenantConfig(baseEnv({ POLL_INTERVAL_SECONDS: '300' })),
    (err) => err instanceof ConfigurationError && /PICPEAK_WEBHOOK_URL/.test(err.message)
  );
  const polling = loadSingleTenantConfig(baseEnv({
    POLL_INTERVAL_SECONDS: '300',
    PICPEAK_WEBHOOK_URL: 'http://picpeak:3001/api/print-sales/connectors/11111111-1111-4111-8111-111111111111/events',
    PICPEAK_CONNECTION_ID: '11111111-1111-4111-8111-111111111111'
  }));
  assert.equal(polling.pollIntervalSeconds, 300);
});

test('resolveTenant middleware attaches req.tenant via resolver seam', async () => {
  const resolver = createTenantResolver({ env: baseEnv() });
  const resolveTenant = createResolveTenantMiddleware(resolver);
  const req = {};
  const tenant = await resolveTenant(req);
  assert.equal(req.tenant, tenant);
  assert.equal(req.tenant.mode, 'test');
});

test('whcc adapter satisfies AdapterInterface and createNotImplementedAdapter throws NOT_IMPLEMENTED', async () => {
  assert.doesNotThrow(() => assertAdapterInterface(whccAdapter));
  assert.equal(whccAdapter.provider, 'whcc');

  const registry = createAdapterRegistry();
  assert.equal(registry.getAdapter('whcc'), whccAdapter);
  assert.deepEqual(registry.listProviders().sort(), ['prodigi', 'whcc']);

  const stub = createNotImplementedAdapter('whcc');
  const tenant = loadSingleTenantConfig(baseEnv({ LAB_PROVIDER: 'whcc' }));
  for (const method of [
    'verifyModeAndAuth',
    'getCapabilities',
    'createQuote',
    'createSubmission',
    'getSubmission',
    'cancelSubmission',
    'parseAndVerifyInboundWebhook'
  ]) {
    await assert.rejects(
      () => stub[method](tenant, {}),
      (err) => err instanceof NotImplementedError && err.statusCode === 501 && err.code === 'NOT_IMPLEMENTED'
    );
  }
});
