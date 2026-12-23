'use strict';

const crypto = require('node:crypto');
const { IdempotencyConflictError, ValidationError } = require('../contract/errors');

const DEFAULT_MAX_ENTRIES = 1000;

/**
 * Produces a deterministic canonical JSON string with object keys sorted recursively
 * so semantically identical payloads hash identically regardless of key order.
 */
function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`).join(',')}}`;
}

/**
 * Computes a SHA-256 hex digest of the canonicalized request payload.
 */
function hashRequestPayload(payload) {
  return crypto.createHash('sha256').update(canonicalizeJson(payload), 'utf8').digest('hex');
}

/**
 * Bounded in-memory LRU cache mapping `Idempotency-Key` ->
 * `{ requestHash, replayStatusCode, response }`.
 *
 * - Exact replay (same key + same requestHash): returns cached `{ statusCode, response }`.
 * - Conflict (same key + different requestHash): throws `IdempotencyConflictError` (409).
 */
class IdempotencyCache {
  /**
   * @param {{ maxEntries?: number }} [options]
   */
  constructor(options = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new ValidationError('IdempotencyCache maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
    /** @type {Map<string, { requestHash: string, replayStatusCode: number, response: Object }>} */
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  /**
   * Looks up an idempotency key. Touches LRU ordering on exact hit.
   * Throws `IdempotencyConflictError` (409) when the payload hash differs.
   *
   * @param {string} key
   * @param {string} requestHash
   * @returns {{ statusCode: number, response: Object } | null}
   */
  lookup(key, requestHash) {
    if (!this.entries.has(key)) {
      return null;
    }
    const entry = this.entries.get(key);
    if (entry.requestHash !== requestHash) {
      throw new IdempotencyConflictError(
        'Idempotency-Key was already used with a different payload'
      );
    }
    // Refresh recency in Map insertion order only on exact match.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return {
      statusCode: entry.replayStatusCode,
      response: structuredClone(entry.response)
    };
  }

  /**
   * Stores a deterministic submission response under the given idempotency key.
   * Evicts the least-recently-used entry when capacity is exceeded.
   *
   * @param {string} key
   * @param {string} requestHash
   * @param {number} replayStatusCode
   * @param {Object} response
   */
  set(key, requestHash, replayStatusCode, response) {
    if (typeof key !== 'string' || key.length === 0) {
      throw new ValidationError('Idempotency key must be a non-empty string');
    }
    if (typeof requestHash !== 'string' || requestHash.length === 0) {
      throw new ValidationError('requestHash must be a non-empty string');
    }
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, {
      requestHash,
      replayStatusCode,
      response: structuredClone(response)
    });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }
  }

  clear() {
    this.entries.clear();
  }
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  canonicalizeJson,
  hashRequestPayload,
  IdempotencyCache
};
