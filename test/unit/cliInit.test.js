'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { runInit, generateDistinctSecrets, sanitizeEnvSuffix } = require('../../bin/cli');
const { createProdigiAdapter } = require('../../src/adapters/prodigi');
const { createAdapterRegistry } = require('../../src/adapters/registry');
const { whccAdapter } = require('../../src/adapters/whcc');
const { createMockProdigiServer } = require('../mocks/mockProdigiServer');
const { ModeMismatchError } = require('../../src/contract/errors');

const CLI_PATH = path.resolve(__dirname, '../../bin/cli.js');

test('generateDistinctSecrets produces distinct base64url secrets and valid webhook token', () => {
  const { outboundSecret, webhookSecret, labWebhookToken } = generateDistinctSecrets();
  assert.notEqual(outboundSecret, webhookSecret);
  assert.notEqual(labWebhookToken, outboundSecret);
  assert.notEqual(labWebhookToken, webhookSecret);
  assert.match(outboundSecret, /^[A-Za-z0-9_-]{43}$/);
  assert.match(webhookSecret, /^[A-Za-z0-9_-]{43}$/);
  assert.match(labWebhookToken, /^[A-Za-z0-9_-]{32}$/);
  assert.equal(sanitizeEnvSuffix('prodigi-eu live'), 'PRODIGI_EU_LIVE');
});

test('bin/cli.js --init prints connector .env, PicPeak env vars, and UI copy-paste block', async () => {
  const output = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI_PATH, '--init'],
      {
        env: {
          ...process.env,
          LAB_PROVIDER: 'prodigi',
          LAB_MODE: 'test',
          CONNECTOR_NAME: 'prodigi_test'
        }
      },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    );
  });

  assert.match(output, /OUTBOUND_SECRET=/);
  assert.match(output, /WEBHOOK_SECRET=/);
  assert.match(output, /POLL_INTERVAL_SECONDS=0/);
  assert.match(output, /PICPEAK_PRINT_LAB_PRODIGI_TEST_OUTBOUND=/);
  assert.match(output, /PICPEAK_PRINT_LAB_PRODIGI_TEST_WEBHOOK=/);
  assert.match(output, /INTEGRATION_PRIVATE_ORIGINS=/);
  assert.match(output, /LIVE mode strictly requires https:\/\//);
});

test('runInit runs read-only Prodigi mode/key verification probe when key and mode are provided', async () => {
  const sandboxMock = createMockProdigiServer({ environment: 'sandbox', apiKey: 'sbx-key-123' });
  const liveMock = createMockProdigiServer({ environment: 'live', apiKey: 'live-key-456' });
  const sandbox = await sandboxMock.start();
  const live = await liveMock.start();

  try {
    const adapter = createProdigiAdapter({ oppositeBaseUrlOverride: live.baseUrl });
    const registry = createAdapterRegistry({ prodigi: adapter, whcc: whccAdapter });
    let printed = '';

    const ok = await runInit({
      env: {
        LAB_PROVIDER: 'prodigi',
        LAB_MODE: 'test',
        PRODIGI_API_KEY: 'sbx-key-123',
        API_BASE_URL_OVERRIDE: sandbox.baseUrl
      },
      adapterRegistry: registry,
      write: (chunk) => { printed += chunk; }
    });
    assert.match(ok.probeStatus, /verified/i);
    assert.match(printed, /Provider probe: verified/);
    assert.match(printed, /PRODIGI_API_KEY=<YOUR_VERIFIED_PRODIGI_API_KEY>/);
    assert.equal(printed.includes('sbx-key-123'), false);

    // Invalid LAB_PROVIDER and LAB_MODE fail even when no probe runs.
    await assert.rejects(
      () => runInit({ env: { LAB_PROVIDER: 'invalid', LAB_MODE: 'test' }, adapterRegistry: registry, write: () => {} }),
      /LAB_PROVIDER/
    );
    await assert.rejects(
      () => runInit({ env: { LAB_PROVIDER: 'prodigi', LAB_MODE: 'staging' }, adapterRegistry: registry, write: () => {} }),
      /LAB_MODE/
    );

    await assert.rejects(
      () => runInit({
        env: {
          LAB_PROVIDER: 'prodigi',
          LAB_MODE: 'test',
          PRODIGI_API_KEY: 'live-key-456',
          API_BASE_URL_OVERRIDE: sandbox.baseUrl
        },
        adapterRegistry: registry,
        write: () => {}
      }),
      ModeMismatchError
    );
  } finally {
    await sandbox.close();
    await live.close();
  }
});

test('bin/cli.js rejects trailing unknown flags with exit code 1', async () => {
  const exitCode = await new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, '--init', '--bogus'], (err) => {
      resolve(err ? err.code : 0);
    });
  });
  assert.equal(exitCode, 1);

  const serveExitCode = await new Promise((resolve) => {
    execFile(process.execPath, [CLI_PATH, 'serve', '--bogus'], (err) => {
      resolve(err ? err.code : 0);
    });
  });
  assert.equal(serveExitCode, 1);
});
