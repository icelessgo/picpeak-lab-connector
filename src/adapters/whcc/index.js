'use strict';

const { assertAdapterInterface, createNotImplementedAdapter } = require('../base');

/**
 * WHCC adapter boundary stub.
 * Validates the full `AdapterInterface` shape and fails cleanly with `NOT_IMPLEMENTED` (501).
 * Never reads `process.env`.
 */
const whccAdapter = assertAdapterInterface(
  createNotImplementedAdapter(
    'whcc',
    'WHCC adapter boundary stub — provider implementation is out of scope for Phase 1'
  )
);

module.exports = whccAdapter;
