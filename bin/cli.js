#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const { createAdapterRegistry } = require('../src/adapters/registry');
const { startFromEnv } = require('../src/server');
const { MODES } = require('../src/contract/schema');

function generateSecret(byteLength = 32) {
  return crypto.randomBytes(byteLength).toString('base64url');
}

function generateDistinctSecrets() {
  const outboundSecret = generateSecret(32);
  let webhookSecret = generateSecret(32);
  while (webhookSecret === outboundSecret) {
    webhookSecret = generateSecret(32);
  }
  let labWebhookToken = generateSecret(24); // 32 URL-safe chars (16..128)
  while (labWebhookToken === outboundSecret || labWebhookToken === webhookSecret) {
    labWebhookToken = generateSecret(24);
  }
  return { outboundSecret, webhookSecret, labWebhookToken };
}

function sanitizeEnvSuffix(raw) {
  return String(raw || 'PRODIGI_TEST')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'PRODIGI_TEST';
}

function printUsage(stream = process.stdout) {
  stream.write(
    [
      'Usage: picpeak-lab-connector [serve | --init | --help]',
      '',
      'Commands:',
      '  serve    Start the print-lab-connector/v1 HTTP server (default)',
      '  --init   Generate distinct secrets, optionally probe Prodigi mode/key, and print setup values',
      '  --help   Show this help message',
      ''
    ].join('\n')
  );
}

/**
 * Generates connector + PicPeak setup env blocks and optionally runs the
 * read-only Prodigi mode/key verification probe.
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   adapterRegistry?: ReturnType<typeof createAdapterRegistry>,
 *   write?: (chunk: string) => void
 * }} [options]
 */
async function runInit(options = {}) {
  const env = options.env || process.env;
  const write = options.write || ((chunk) => process.stdout.write(chunk));
  const adapterRegistry = options.adapterRegistry || createAdapterRegistry();

  const provider = String(env.LAB_PROVIDER || 'prodigi').trim().toLowerCase();
  if (!['prodigi', 'whcc'].includes(provider)) {
    throw new Error('LAB_PROVIDER must be one of: prodigi, whcc');
  }
  const modeRaw = String(env.LAB_MODE || '').trim().toLowerCase();
  if (modeRaw && !MODES.includes(modeRaw)) {
    throw new Error(`LAB_MODE must be one of: ${MODES.join(', ')}`);
  }
  const mode = modeRaw || 'test';
  const artworkMode = String(env.ARTWORK_MODE || 'direct').trim().toLowerCase() === 'proxy'
    ? 'proxy'
    : 'direct';
  const apiKey = String(
    (provider === 'prodigi' ? env.PRODIGI_API_KEY : env.WHCC_API_KEY) ||
    env.LAB_API_KEY ||
    ''
  ).trim();
  const skipProbe = String(env.SKIP_STARTUP_PROBE || '').trim().toLowerCase() === 'true';

  const defaultSuffix = `${provider}_${mode}`.toUpperCase();
  const suffix = sanitizeEnvSuffix(env.CONNECTOR_NAME || defaultSuffix);
  const envPrefix = `PICPEAK_PRINT_LAB_${suffix}`;
  const defaultBaseUrl = mode === 'live'
    ? 'https://lab-connector.yourdomain.com'
    : 'http://picpeak-lab-connector:8080';
  const connectorBaseUrl = String(env.CONNECTOR_BASE_URL || defaultBaseUrl).trim().replace(/\/+$/, '');

  let verified = false;
  let probeStatus = 'skipped (set PRODIGI_API_KEY and LAB_MODE to verify)';
  if (apiKey && modeRaw && !skipProbe) {
    const adapter = adapterRegistry.getAdapter(provider);
    const apiBaseUrlOverride = String(env.API_BASE_URL_OVERRIDE || '').trim() || null;
    await adapter.verifyModeAndAuth({
      tenantId: 'init',
      connectionId: null,
      provider,
      mode: modeRaw,
      apiKey,
      outboundSecret: 'init-unused-outbound',
      webhookSecret: 'init-unused-webhook',
      artworkMode,
      picpeakWebhookUrl: null,
      labWebhookToken: null,
      publicBaseUrl: null,
      apiBaseUrlOverride,
      pollIntervalSeconds: 0
    });
    verified = true;
    probeStatus = `verified (${provider} ${modeRaw.toUpperCase()} key accepted)`;
  }

  const apiKeyPlaceholder = verified
    ? (provider === 'whcc' ? '<YOUR_VERIFIED_WHCC_API_KEY>' : '<YOUR_VERIFIED_PRODIGI_API_KEY>')
    : '<YOUR_LAB_API_KEY>';

  const { outboundSecret, webhookSecret, labWebhookToken } = generateDistinctSecrets();

  const lines = [
    '# PicPeak Lab Connector Setup (--init)',
    `# Provider probe: ${probeStatus}`,
    '',
    '# 1) Save these environment variables for the picpeak-lab-connector container (.env):',
    'PORT=8080',
    `LAB_PROVIDER=${provider}`,
    `LAB_MODE=${mode}`,
    `${provider === 'whcc' ? 'WHCC_API_KEY' : 'PRODIGI_API_KEY'}=${apiKeyPlaceholder}`,
    `OUTBOUND_SECRET=${outboundSecret}`,
    `WEBHOOK_SECRET=${webhookSecret}`,
    `ARTWORK_MODE=${artworkMode}`,
    '# Optional: set after creating the connection in PicPeak (for inbound push updates):',
    '# PICPEAK_CONNECTION_ID=<CONNECTION_UUID_FROM_PICPEAK>',
    '# PICPEAK_WEBHOOK_URL=https://picpeak.yourdomain.com/api/print-sales/connectors/<CONNECTION_UUID>/events',
    '# Optional: required only if using inbound lab webhooks or prodigi + ARTWORK_MODE=proxy:',
    `# LAB_WEBHOOK_TOKEN=${labWebhookToken}`,
    '# PUBLIC_BASE_URL=https://lab-connector.yourdomain.com',
    'POLL_INTERVAL_SECONDS=0',
    '',
    '# 2) Add these matching environment variables to PicPeak backend:',
    `${envPrefix}_OUTBOUND=${outboundSecret}`,
    `${envPrefix}_WEBHOOK=${webhookSecret}`,
    `INTEGRATION_PRIVATE_ORIGINS=${connectorBaseUrl}`,
    '',
    '# 3) Paste into PicPeak -> Settings -> Print Sales -> API Connections:',
    `#   Name:          ${provider === 'prodigi' ? 'Prodigi' : 'WHCC'} (${mode})`,
    `#   Base URL:      ${connectorBaseUrl}`,
    `#   Mode:          ${mode}`,
    '#   Secret Source: env_ref',
    `#   Secret Prefix: ${envPrefix}`,
    '#   Note:          LIVE mode strictly requires https:// terminated by a reverse proxy',
    '#                  (Traefik, Caddy, Nginx, or Cloudflare Tunnel). No built-in ACME TLS.',
    ''
  ];

  write(lines.join('\n'));
  return {
    provider,
    mode,
    artworkMode,
    envPrefix,
    connectorBaseUrl,
    probeStatus,
    outboundSecret,
    webhookSecret,
    labWebhookToken
  };
}

async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0] || 'serve';
  if (argv.length > 1) {
    process.stderr.write(`Unexpected argument(s): ${argv.slice(1).join(' ')}\n`);
    printUsage(process.stderr);
    process.exit(1);
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage();
    return;
  }
  if (cmd === '--init' || cmd === 'init') {
    await runInit();
    return;
  }
  if (cmd === 'serve') {
    await startFromEnv();
    return;
  }
  process.stderr.write(`Unknown command: ${cmd}\n`);
  printUsage(process.stderr);
  process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[picpeak-lab-connector] fatal: ${err?.message || err}\n`);
    process.exit(1);
  });
}

module.exports = {
  generateDistinctSecrets,
  sanitizeEnvSuffix,
  runInit,
  main
};
