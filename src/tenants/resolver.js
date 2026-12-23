'use strict';

const { ConfigurationError } = require('../contract/errors');
const { loadSingleTenantConfig, createSingleTenantShim } = require('./singleTenantShim');

/**
 * Seam for tenant resolution.
 * Tier 1 returns a singleton resolver loaded from env vars via `singleTenantShim`.
 * Tier 2 can pass a custom `resolver` (e.g., DB/Redis lookup by path prefix or header)
 * without changing any route handler or adapter.
 *
 * @param {{ resolver?: import('./types').TenantResolver, tenantConfig?: import('./types').TenantConfig, env?: NodeJS.ProcessEnv }} [options]
 * @returns {import('./types').TenantResolver}
 */
function createTenantResolver(options = {}) {
  if (options.resolver) {
    if (typeof options.resolver.resolve !== 'function') {
      throw new ConfigurationError('Custom tenant resolver must implement resolve(req)');
    }
    return options.resolver;
  }
  const tenantConfig = options.tenantConfig || loadSingleTenantConfig(options.env);
  return createSingleTenantShim(tenantConfig);
}

module.exports = {
  createTenantResolver
};
