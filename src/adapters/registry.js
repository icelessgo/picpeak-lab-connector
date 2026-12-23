'use strict';

const { ConfigurationError } = require('../contract/errors');
const { assertAdapterInterface, createNotImplementedAdapter } = require('./base');
const whccAdapter = require('./whcc');

/**
 * Default adapter registry for Milestone 1.
 * - `whcc`: boundary stub (throws `NOT_IMPLEMENTED`).
 * - `prodigi`: placeholder boundary stub until Milestone 2 lands `src/adapters/prodigi/`.
 */
function createDefaultAdapters() {
  return {
    prodigi: createNotImplementedAdapter(
      'prodigi',
      'Prodigi v4 adapter is scheduled for Milestone 2'
    ),
    whcc: whccAdapter
  };
}

/**
 * Creates a registry mapping `LAB_PROVIDER` names to validated `AdapterInterface` modules.
 *
 * @param {Record<string, import('../tenants/types').AdapterInterface>} [initialAdapters]
 */
function createAdapterRegistry(initialAdapters = createDefaultAdapters()) {
  const map = new Map();
  for (const [provider, adapter] of Object.entries(initialAdapters)) {
    const validated = assertAdapterInterface(adapter);
    if (validated.provider !== provider) {
      throw new ConfigurationError(
        `Adapter registry key "${provider}" does not match adapter.provider "${validated.provider}"`
      );
    }
    map.set(provider, validated);
  }

  return {
    /**
     * @param {string} provider
     * @returns {import('../tenants/types').AdapterInterface}
     */
    getAdapter(provider) {
      const adapter = map.get(provider);
      if (!adapter) {
        throw new ConfigurationError(
          `No adapter registered for provider "${provider}"`,
          'UNKNOWN_PROVIDER'
        );
      }
      return adapter;
    },

    listProviders() {
      return Array.from(map.keys());
    }
  };
}

module.exports = {
  createDefaultAdapters,
  createAdapterRegistry
};
