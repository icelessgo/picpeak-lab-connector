'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_MAX_ENTRIES,
  hashRequestPayload,
  IdempotencyCache
} = require('../../src/core/idempotencyCache');
const { IdempotencyConflictError } = require('../../src/contract/errors');

test('hashRequestPayload is canonical regardless of object key order', () => {
  const a = { b: 1, a: { z: true, y: [2, 1] }, omitted: undefined };
  const b = { a: { y: [2, 1], z: true }, b: 1 };
  assert.equal(hashRequestPayload(a), hashRequestPayload(b));
  assert.notEqual(hashRequestPayload({ a: 1 }), hashRequestPayload({ a: 2 }));
});

test('IdempotencyCache defaults to 1,000 entries and handles exact replay vs 409 conflict', () => {
  const cache = new IdempotencyCache();
  assert.equal(cache.maxEntries, DEFAULT_MAX_ENTRIES);
  assert.equal(DEFAULT_MAX_ENTRIES, 1000);

  const hashA = hashRequestPayload({ item: 'A' });
  const hashB = hashRequestPayload({ item: 'B' });
  const original = { status: 'accepted', nested: { count: 1 } };

  assert.equal(cache.lookup('key-0123456789abcdef', hashA), null);
  cache.set('key-0123456789abcdef', hashA, 200, original);

  // Mutating original object does not mutate cached copy.
  original.nested.count = 999;

  const hit = cache.lookup('key-0123456789abcdef', hashA);
  assert.deepEqual(hit, { statusCode: 200, response: { status: 'accepted', nested: { count: 1 } } });

  // Mutating returned object does not mutate cached copy.
  hit.response.nested.count = 42;
  assert.equal(cache.lookup('key-0123456789abcdef', hashA).response.nested.count, 1);

  // Same key + different payload hash -> 409 IDEMPOTENCY_CONFLICT.
  assert.throws(
    () => cache.lookup('key-0123456789abcdef', hashB),
    (err) => err instanceof IdempotencyConflictError && err.statusCode === 409 && err.code === 'IDEMPOTENCY_CONFLICT'
  );
});

test('IdempotencyCache evicts least-recently-used entries when exceeding maxEntries', () => {
  const cache = new IdempotencyCache({ maxEntries: 3 });
  const h1 = hashRequestPayload({ n: 1 });
  const h2 = hashRequestPayload({ n: 2 });
  const h3 = hashRequestPayload({ n: 3 });
  const h4 = hashRequestPayload({ n: 4 });

  cache.set('k1', h1, 200, { n: 1 });
  cache.set('k2', h2, 200, { n: 2 });
  cache.set('k3', h3, 200, { n: 3 });

  // Touch k1 so k2 becomes least-recently-used.
  assert.ok(cache.lookup('k1', h1));

  cache.set('k4', h4, 200, { n: 4 });
  assert.equal(cache.size, 3);
  assert.ok(cache.lookup('k1', h1));
  assert.equal(cache.lookup('k2', h2), null);
  assert.ok(cache.lookup('k3', h3));
  assert.ok(cache.lookup('k4', h4));
});
