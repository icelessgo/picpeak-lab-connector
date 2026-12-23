'use strict';

const {
  ConfigurationError,
  ModeMismatchError,
  NotImplementedError
} = require('../contract/errors');
const { assertModeParity } = require('../contract/schema');

const REQUIRED_ADAPTER_METHODS = Object.freeze([
  'verifyModeAndAuth',
  'getCapabilities',
  'createQuote',
  'createSubmission',
  'getSubmission',
  'cancelSubmission',
  'parseAndVerifyInboundWebhook'
]);

/**
 * Validates that an adapter object satisfies the tenant-ready `AdapterInterface`.
 *
 * @param {import('../tenants/types').AdapterInterface} adapter
 * @returns {import('../tenants/types').AdapterInterface}
 */
function assertAdapterInterface(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new ConfigurationError('Adapter must be an object');
  }
  if (typeof adapter.provider !== 'string' || adapter.provider.trim().length === 0) {
    throw new ConfigurationError('Adapter must declare a non-empty provider string');
  }
  for (const methodName of REQUIRED_ADAPTER_METHODS) {
    if (typeof adapter[methodName] !== 'function') {
      throw new ConfigurationError(
        `Adapter "${adapter.provider}" is missing required method "${methodName}"`
      );
    }
  }
  return adapter;
}

/**
 * Builds a boundary stub adapter whose methods all reject with `NotImplementedError` (501).
 *
 * @param {string} provider
 * @param {string} [detail]
 * @returns {import('../tenants/types').AdapterInterface}
 */
function createNotImplementedAdapter(provider, detail = 'Adapter is not yet implemented') {
  const fail = (method) => async () => {
    throw new NotImplementedError(
      `${provider}.${method}: ${detail}`,
      'NOT_IMPLEMENTED',
      { provider, method }
    );
  };
  return assertAdapterInterface(
    Object.freeze({
      provider,
      verifyModeAndAuth: fail('verifyModeAndAuth'),
      getCapabilities: fail('getCapabilities'),
      createQuote: fail('createQuote'),
      createSubmission: fail('createSubmission'),
      getSubmission: fail('getSubmission'),
      cancelSubmission: fail('cancelSubmission'),
      parseAndVerifyInboundWebhook: fail('parseAndVerifyInboundWebhook')
    })
  );
}

module.exports = {
  REQUIRED_ADAPTER_METHODS,
  ModeMismatchError,
  NotImplementedError,
  assertModeParity,
  assertAdapterInterface,
  createNotImplementedAdapter
};
