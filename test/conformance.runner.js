'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const path = require('node:path');
const { createMockProdigiServer } = require('./mocks/mockProdigiServer');

const CONNECTOR_ROOT = path.resolve(__dirname, '..');
const UPSTREAM_BACKEND_DIR = process.env.PICPEAK_UPSTREAM_BACKEND_DIR
  || path.resolve(CONNECTOR_ROOT, '../picpeak-upstream/backend');
const CONFORMANCE_TEST_FILE = '__tests__/services/printLabConnectorConformance.test.js';

const CONFORMANCE_SKUS = {
  'PRINT-10X15-LUSTRE': 4.5,
  'PRINT-20X30-MATTE': 9.25,
  'FRAME-30X40-OAK': 38.0
};

async function waitForHealthz(baseUrl, childProc, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childProc && (childProc.exitCode !== null || childProc.signalCode !== null)) {
      throw new Error(
        `Connector exited early before becoming ready (${childProc.signalCode ? `signal ${childProc.signalCode}` : `code ${childProc.exitCode}`})`
      );
    }
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
    } catch {
      // Retry until ready.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Connector did not become ready at ${baseUrl}/healthz within ${timeoutMs}ms`);
}

function runCommand(cmd, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
      }
    });
  });
}

async function getEphemeralPort() {
  const net = require('node:net');
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function main() {
  const sandboxKey = `sandbox_conf_${crypto.randomBytes(12).toString('hex')}`;
  const outboundSecret = crypto.randomBytes(32).toString('base64url');
  const webhookSecret = crypto.randomBytes(32).toString('base64url');

  const mockProdigi = createMockProdigiServer({
    environment: 'sandbox',
    apiKey: sandboxKey,
    knownSkus: CONFORMANCE_SKUS
  });
  const prodigi = await mockProdigi.start();
  let connectorProc = null;

  try {
    const port = await getEphemeralPort();
    const connectorUrl = `http://127.0.0.1:${port}`;

    connectorProc = spawn(process.execPath, ['bin/cli.js', 'serve'], {
      cwd: CONNECTOR_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        LAB_PROVIDER: 'prodigi',
        LAB_MODE: 'test',
        PRODIGI_API_KEY: sandboxKey,
        OUTBOUND_SECRET: outboundSecret,
        WEBHOOK_SECRET: webhookSecret,
        ARTWORK_MODE: 'direct',
        API_BASE_URL_OVERRIDE: prodigi.baseUrl,
        POLL_INTERVAL_SECONDS: '0'
      },
      stdio: ['ignore', 'inherit', 'inherit']
    });

    await waitForHealthz(connectorUrl, connectorProc);
    console.info(`[conformance] running unmodified PicPeak suite against ${connectorUrl}`);
    await runCommand(
      'npx',
      ['jest', CONFORMANCE_TEST_FILE, '--runInBand'],
      {
        cwd: UPSTREAM_BACKEND_DIR,
        env: {
          ...process.env,
          PRINT_LAB_CONFORMANCE_URL: connectorUrl,
          PRINT_LAB_CONFORMANCE_SECRET: outboundSecret,
          PRINT_LAB_CONFORMANCE_MODE: 'test'
        }
      }
    );
    console.info('[conformance] PicPeak conformance suite PASSED');
  } finally {
    if (connectorProc && connectorProc.exitCode === null && connectorProc.signalCode === null) {
      connectorProc.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          connectorProc.kill('SIGKILL');
          resolve();
        }, 3000);
        connectorProc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await prodigi.close();
  }
}

main().catch((err) => {
  console.error(`[conformance] FAILED: ${err?.message || err}`);
  process.exit(1);
});
