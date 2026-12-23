'use strict';

const { ConfigurationError } = require('../contract/errors');

/**
 * Resolves the active `TenantConfig` for an incoming request and attaches it to `req.tenant`.
 *
 * @param {import('../tenants/types').TenantResolver} tenantResolver
 */
function createResolveTenantMiddleware(tenantResolver) {
  if (!tenantResolver || typeof tenantResolver.resolve !== 'function') {
    throw new ConfigurationError('tenantResolver with a resolve(req) method is required');
  }
  return async function resolveTenant(req) {
    const tenant = await tenantResolver.resolve(req);
    if (!tenant || typeof tenant !== 'object' || !tenant.mode || !tenant.outboundSecret) {
      throw new ConfigurationError('Resolved tenant configuration is incomplete');
    }
    req.tenant = tenant;
    return tenant;
  };
}

module.exports = {
  createResolveTenantMiddleware
};
