'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createAppServer } = require('../../src/server');
const { createProdigiAdapter, listProdigiSubmissionStatuses } = require('../../src/adapters/prodigi');
const { createAdapterRegistry } = require('../../src/adapters/registry');
const { whccAdapter } = require('../../src/adapters/whcc');
const {
  ArtworkProxyGrantStore,
  openVerifiedArtworkStream
} = require('../../src/core/artworkFetcher');
const { createWebhookRelay, buildWebhookEnvelope } = require('../../src/core/webhookRelay');
const { createStatusPoller } = require('../../src/core/statusPoller');
const { loadSingleTenantConfig } = require('../../src/tenants/singleTenantShim');
const { signConnectorPayload, verifyConnectorSignature } = require('../../src/contract/hmac');
const { ConfigurationError } = require('../../src/contract/errors');
const {
  CONTRACT_VERSION,
  SIGNATURE_HEADER,
  IDEMPOTENCY_HEADER,
  validateWebhookEvent
} = require('../../src/contract/schema');
const { createMockProdigiServer } = require('../mocks/mockProdigiServer');

const OUTBOUND_SECRET = 'outbound-secret-0123456789abcdef';
const WEBHOOK_SECRET = 'webhook-secret-fedcba9876543210';
const SANDBOX_KEY = 'sandbox_prodigi_key_m3';
const LAB_WEBHOOK_TOKEN = 'lab_wh_token_0123456789abcdef';
const CONNECTION_ID = '11111111-1111-4111-8111-111111111111';

const ARTWORK_BYTES = Buffer.from('picpeak-m3-synthetic-artwork-bytes-v1');
const ARTWORK_SHA256 = crypto.createHash('sha256').update(ARTWORK_BYTES).digest('hex');

function startMockArtworkServer({ requireSigned = true } = {}) {
  let mode = 'ok';
  const requests = [];
  const server = http.createServer((req, res) => {
    const sig = req.headers[SIGNATURE_HEADER];
    requests.push({ method: req.method, url: req.url, signature: sig || null });

    if (requireSigned) {
      const requestPath = (req.url || '/').split('?')[0];
      const check = verifyConnectorSignature({
        rawBody: `${(req.method || 'GET').toUpperCase()} ${requestPath}`,
        signatureHeader: sig,
        secret: WEBHOOK_SECRET
      });
      if (!check.valid) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid artwork signature' }));
        return;
      }
    }

    if (mode === 'expired') {
      res.writeHead(410, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Expired' }));
      return;
    }

    const body = mode === 'corrupt'
      ? Buffer.from('picpeak-m3-CORRUPTED-artwork-bytes-v1')
      : ARTWORK_BYTES;
    const advertisedLen = mode === 'bad_length' ? ARTWORK_BYTES.length + 10 : body.length;

    res.writeHead(200, {
      'content-type': 'image/jpeg',
      'content-length': String(advertisedLen),
      etag: `"${ARTWORK_SHA256}"`,
      'x-content-sha256': ARTWORK_SHA256
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(body);
  });

  return {
    requests,
    setMode(next) { mode = next; },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return {
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((resolve) => server.close(resolve))
      };
    }
  };
}

function startMockPicPeakWebhookSink() {
  const received = [];
  const seenEventIds = new Set();
  let responsePlan = []; // queue of HTTP statuses

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const sig = req.headers[SIGNATURE_HEADER];
      const sigCheck = verifyConnectorSignature({
        rawBody,
        signatureHeader: sig,
        secret: WEBHOOK_SECRET
      });

      if (responsePlan.length > 0) {
        const nextStatus = responsePlan.shift();
        if (nextStatus >= 300) {
          const headers = { 'content-type': 'application/json' };
          if (nextStatus < 400) {
            headers.location = 'https://redirect.example/target';
          }
          res.writeHead(nextStatus, headers);
          res.end(JSON.stringify({ error: `Simulated HTTP ${nextStatus}` }));
          return;
        }
      }

      if (!sigCheck.valid) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bad signature' }));
        return;
      }

      const envelope = validateWebhookEvent(JSON.parse(rawBody.toString('utf8')));
      const duplicate = seenEventIds.has(envelope.eventId);
      seenEventIds.add(envelope.eventId);
      received.push({ envelope, rawBody: rawBody.toString('utf8'), duplicate });

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return {
    received,
    setResponsePlan(statuses) { responsePlan = [...statuses]; },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return {
        url: `http://127.0.0.1:${server.address().port}/api/print-sales/connectors/${CONNECTION_ID}/events`,
        close: () => new Promise((resolve) => server.close(resolve))
      };
    }
  };
}

function sendHttp(baseUrl, method, pathname, { body = null, headers = {}, secret = null } = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = { ...headers };
    if (body !== null) {
      reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = Buffer.byteLength(rawBody);
    }
    if (secret) {
      reqHeaders[SIGNATURE_HEADER] = signConnectorPayload(rawBody, secret);
    }
    const parsed = new URL(pathname, baseUrl);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on('error', reject);
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

function makeSubmissionReq(artworkUrl, overrides = {}) {
  return {
    contractVersion: CONTRACT_VERSION,
    submissionId: crypto.randomUUID(),
    orderId: crypto.randomUUID(),
    mode: 'test',
    snapshotHash: 'a'.repeat(64),
    artworkVersion: 'b'.repeat(64),
    recipient: {
      name: 'Ada Lovelace',
      line1: '10 Abbey Street',
      city: 'Dublin',
      postalCode: 'D01 F5P2',
      country: 'IE'
    },
    shippingServiceCode: 'Standard',
    items: [
      {
        orderItemIndex: 0,
        quantity: 1,
        externalProductCode: 'GLOBAL-PAP-4X6',
        externalOptions: { finish: 'lustre' },
        artwork: {
          url: artworkUrl,
          expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
          sha256: ARTWORK_SHA256,
          sizeBytes: ARTWORK_BYTES.length,
          mimeType: 'image/jpeg',
          widthPx: 1200,
          heightPx: 1800,
          widthMm: 102,
          heightMm: 152,
          dpi: 300,
          colourSpace: 'srgb'
        }
      }
    ],
    ...overrides
  };
}

test('singleTenantShim rejects short LAB_WEBHOOK_TOKEN and secret reuse', () => {
  assert.throws(
    () => loadSingleTenantConfig({
      LAB_PROVIDER: 'prodigi',
      LAB_MODE: 'test',
      OUTBOUND_SECRET,
      WEBHOOK_SECRET,
      LAB_WEBHOOK_TOKEN: 'too-short'
    }),
    (err) => err instanceof ConfigurationError && /LAB_WEBHOOK_TOKEN/.test(err.message)
  );
  assert.throws(
    () => loadSingleTenantConfig({
      LAB_PROVIDER: 'prodigi',
      LAB_MODE: 'test',
      OUTBOUND_SECRET,
      WEBHOOK_SECRET,
      LAB_WEBHOOK_TOKEN: OUTBOUND_SECRET
    }),
    (err) => err instanceof ConfigurationError && /distinct/.test(err.message)
  );
  assert.throws(
    () => loadSingleTenantConfig({
      LAB_PROVIDER: 'prodigi',
      LAB_MODE: 'test',
      OUTBOUND_SECRET,
      WEBHOOK_SECRET,
      LAB_WEBHOOK_TOKEN: WEBHOOK_SECRET
    }),
    (err) => err instanceof ConfigurationError && /distinct/.test(err.message)
  );
});

test('ARTWORK_MODE=direct passes PicPeak URL through; ARTWORK_MODE=proxy streams verified bytes with zero disk', async () => {
  const artworkMock = startMockArtworkServer({ requireSigned: true });
  const unsignedArtworkMock = startMockArtworkServer({ requireSigned: false });
  const prodigiMock = createMockProdigiServer({ environment: 'sandbox', apiKey: SANDBOX_KEY });
  const art = await artworkMock.start();
  const unsignedArt = await unsignedArtworkMock.start();
  const prodigi = await prodigiMock.start();

  const grantStore = new ArtworkProxyGrantStore();
  let connectorServer;

  try {
    // 1. Direct mode passthrough
    const directServer = createAppServer({
      env: {
        LAB_PROVIDER: 'prodigi',
        LAB_MODE: 'test',
        PRODIGI_API_KEY: SANDBOX_KEY,
        OUTBOUND_SECRET,
        WEBHOOK_SECRET,
        ARTWORK_MODE: 'direct',
        API_BASE_URL_OVERRIDE: prodigi.baseUrl
      },
      adapterRegistry: createAdapterRegistry({ prodigi: createProdigiAdapter(), whcc: whccAdapter })
    });
    await new Promise((resolve) => directServer.listen(0, '127.0.0.1', resolve));
    const directUrl = `http://127.0.0.1:${directServer.address().port}`;
    const sourceArtUrl = `${art.baseUrl}/api/print-sales/artwork/tok-direct`;

    const directSub = await sendHttp(directUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-m3-direct-sub-0001' },
      body: makeSubmissionReq(sourceArtUrl),
      secret: OUTBOUND_SECRET
    });
    assert.equal(directSub.statusCode, 201);
    const directOrderReq = prodigiMock.requests.find((r) => r.method === 'POST' && r.pathname === '/v5/orders');
    assert.equal(directOrderReq.body.items[0].assets[0].url, sourceArtUrl);
    assert.equal(artworkMock.requests.length, 0);
    await new Promise((resolve) => directServer.close(resolve));

    // 2. Proxy mode with ephemeral zero-disk streaming
    const publicBaseUrl = 'https://connector.example.test';
    connectorServer = createAppServer({
      grantStore,
      env: {
        LAB_PROVIDER: 'prodigi',
        LAB_MODE: 'test',
        PRODIGI_API_KEY: SANDBOX_KEY,
        OUTBOUND_SECRET,
        WEBHOOK_SECRET,
        ARTWORK_MODE: 'proxy',
        PUBLIC_BASE_URL: publicBaseUrl,
        API_BASE_URL_OVERRIDE: prodigi.baseUrl
      },
      adapterRegistry: createAdapterRegistry({ prodigi: createProdigiAdapter(), whcc: whccAdapter })
    });
    await new Promise((resolve) => connectorServer.listen(0, '127.0.0.1', resolve));
    const proxyServerUrl = `http://127.0.0.1:${connectorServer.address().port}`;
    const privateArtUrl = `${art.baseUrl}/api/print-sales/artwork/tok-private`;

    prodigiMock.requests.length = 0;
    const proxySub = await sendHttp(proxyServerUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-m3-proxy-sub-00001' },
      body: makeSubmissionReq(privateArtUrl),
      secret: OUTBOUND_SECRET
    });
    assert.equal(proxySub.statusCode, 201);

    const proxyOrderReq = prodigiMock.requests.find((r) => r.method === 'POST' && r.pathname === '/v5/orders');
    const handedToProdigi = proxyOrderReq.body.items[0].assets[0].url;
    assert.ok(handedToProdigi.startsWith(`${publicBaseUrl}/artwork-proxy/`));
    const grantPath = new URL(handedToProdigi).pathname;

    // Prodigi pulls without signature; connector signs outbound request to PicPeak server-side.
    const headRes = await sendHttp(proxyServerUrl, 'HEAD', grantPath);
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.headers['content-length'], String(ARTWORK_BYTES.length));
    assert.equal(headRes.headers['cache-control'], 'no-store');

    const getRes = await sendHttp(proxyServerUrl, 'GET', grantPath);
    assert.equal(getRes.statusCode, 200);
    assert.deepEqual(getRes.body, ARTWORK_BYTES);
    assert.equal(getRes.headers['x-content-sha256'], ARTWORK_SHA256);
    assert.equal(getRes.headers['x-content-type-options'], 'nosniff');
    assert.ok(artworkMock.requests[0].signature);

    // Unknown grant -> 404
    const missingGrant = await sendHttp(proxyServerUrl, 'GET', '/artwork-proxy/nonexistent-grant-id-000000');
    assert.equal(missingGrant.statusCode, 404);

    // Expired grant -> 410
    const expiredGrant = grantStore.issue({
      tenantId: 'default',
      sourceUrl: privateArtUrl,
      expiresAtMs: Date.now() - 1000,
      sha256: ARTWORK_SHA256,
      sizeBytes: ARTWORK_BYTES.length,
      mimeType: 'image/jpeg'
    });
    const expRes = await sendHttp(proxyServerUrl, 'GET', `/artwork-proxy/${expiredGrant.grantId}`);
    assert.equal(expRes.statusCode, 410);

    // Upstream Content-Length mismatch -> 422
    artworkMock.setMode('bad_length');
    const badLenRes = await sendHttp(proxyServerUrl, 'GET', grantPath);
    assert.equal(badLenRes.statusCode, 422);

    // Upstream expired -> 410
    artworkMock.setMode('expired');
    const upExpRes = await sendHttp(proxyServerUrl, 'GET', grantPath);
    assert.equal(upExpRes.statusCode, 410);

    // Corrupted bytes with matching Content-Length -> stream aborted (never delivers intact body)
    artworkMock.setMode('corrupt');
    await assert.rejects(() => sendHttp(proxyServerUrl, 'GET', grantPath));

    // Unsigned PicPeak artwork fetch mode works when signed=false.
    const unsignedStream = await openVerifiedArtworkStream({
      sourceUrl: `${unsignedArt.baseUrl}/api/print-sales/artwork/tok-unsigned`,
      expectedSha256: ARTWORK_SHA256,
      expectedSizeBytes: ARTWORK_BYTES.length,
      outboundSecret: OUTBOUND_SECRET,
      signed: false
    });
    const unsignedChunks = [];
    for await (const chunk of unsignedStream.stream) {
      unsignedChunks.push(chunk);
    }
    assert.deepEqual(Buffer.concat(unsignedChunks), ARTWORK_BYTES);
    assert.equal(unsignedArtworkMock.requests[0].signature, null);
  } finally {
    if (connectorServer) await new Promise((resolve) => connectorServer.close(resolve));
    await art.close();
    await unsignedArt.close();
    await prodigi.close();
  }
});

test('inbound Prodigi webhook enforces token auth, zero-trust re-fetch, HMAC relay, duplicates, and retry backoff', async () => {
  const prodigiMock = createMockProdigiServer({ environment: 'sandbox', apiKey: SANDBOX_KEY });
  const webhookSink = startMockPicPeakWebhookSink();
  const prodigi = await prodigiMock.start();
  const sink = await webhookSink.start();
  const delays = [];

  const webhookRelay = createWebhookRelay({
    baseDelayMs: 10,
    maxAttempts: 3,
    sleepImpl: async (ms) => { delays.push(ms); }
  });

  const server = createAppServer({
    webhookRelay,
    env: {
      LAB_PROVIDER: 'prodigi',
      LAB_MODE: 'test',
      PRODIGI_API_KEY: SANDBOX_KEY,
      OUTBOUND_SECRET,
      WEBHOOK_SECRET,
      PICPEAK_CONNECTION_ID: CONNECTION_ID,
      PICPEAK_WEBHOOK_URL: sink.url,
      LAB_WEBHOOK_TOKEN,
      API_BASE_URL_OVERRIDE: prodigi.baseUrl
    },
    adapterRegistry: createAdapterRegistry({ prodigi: createProdigiAdapter(), whcc: whccAdapter })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Create an authoritative InProgress order on Prodigi mock.
    const subReq = makeSubmissionReq('https://studio.example/art.jpg');
    const created = await sendHttp(baseUrl, 'POST', '/v1/submissions', {
      headers: { [IDEMPOTENCY_HEADER]: 'idem-m3-webhook-sub-0001' },
      body: subReq,
      secret: OUTBOUND_SECRET
    });
    assert.equal(created.statusCode, 201);
    const prodigiOrderId = JSON.parse(created.body.toString('utf8')).providerSubmissionRef;

    // 1. Wrong token rejected with 401
    const badToken = await sendHttp(baseUrl, 'POST', '/webhooks/prodigi/wrong_token_0123456789', {
      body: { id: 'evt-bad', subject: prodigiOrderId }
    });
    assert.equal(badToken.statusCode, 401);

    // 2. Forged status in CloudEvent body is IGNORED in favor of authoritative Prodigi GET.
    const cloudEvent = {
      id: 'ce-evt-0001',
      type: 'org.prodigi.order.status.stage.changed#Complete',
      time: '2026-12-23T12:10:00.000Z',
      subject: prodigiOrderId,
      data: { order: { status: { stage: 'Complete' } } } // forged!
    };
    const delivered = await sendHttp(baseUrl, 'POST', `/webhooks/prodigi/${LAB_WEBHOOK_TOKEN}`, {
      body: cloudEvent
    });
    assert.equal(delivered.statusCode, 200);
    assert.equal(JSON.parse(delivered.body.toString('utf8')).relayed, 1);
    assert.equal(webhookSink.received.length, 1);
    assert.equal(webhookSink.received[0].envelope.eventId, 'ce-evt-0001');
    assert.equal(webhookSink.received[0].envelope.type, 'submission.accepted');
    assert.equal(webhookSink.received[0].envelope.rawProviderStatus, 'in_progress');

    // 3. Duplicate CloudEvent delivery is handled safely.
    const dupRes = await sendHttp(baseUrl, 'POST', `/webhooks/prodigi/${LAB_WEBHOOK_TOKEN}`, {
      body: cloudEvent
    });
    assert.equal(dupRes.statusCode, 200);
    assert.equal(webhookSink.received[1].duplicate, true);

    // 4. Retry backoff on transient 500s succeeds on attempt 3 (delays 10ms, 20ms).
    webhookSink.setResponsePlan([500, 502, 200]);
    const retryRes = await sendHttp(baseUrl, 'POST', `/webhooks/prodigi/${LAB_WEBHOOK_TOKEN}`, {
      body: { ...cloudEvent, id: 'ce-evt-retry-0002' }
    });
    assert.equal(retryRes.statusCode, 200);
    assert.deepEqual(delays, [10, 20]);

    // 5. Non-retryable 400 and 302 redirect do NOT retry and return 422.
    delays.length = 0;
    webhookSink.setResponsePlan([400]);
    const noRetry = await sendHttp(baseUrl, 'POST', `/webhooks/prodigi/${LAB_WEBHOOK_TOKEN}`, {
      body: { ...cloudEvent, id: 'ce-evt-400-0003' }
    });
    assert.equal(noRetry.statusCode, 422);
    assert.deepEqual(delays, []);

    webhookSink.setResponsePlan([302]);
    const noRedirectRetry = await sendHttp(baseUrl, 'POST', `/webhooks/prodigi/${LAB_WEBHOOK_TOKEN}`, {
      body: { ...cloudEvent, id: 'ce-evt-302-0004' }
    });
    assert.equal(noRedirectRetry.statusCode, 422);
    assert.match(noRedirectRetry.body.toString('utf8'), /disallowed redirect/i);
    assert.deepEqual(delays, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await sink.close();
    await prodigi.close();
  }
});

test('statusPoller is disabled at 0, deduplicates unchanged fingerprints, retries failures, and stops cleanly', async () => {
  const prodigiMock = createMockProdigiServer({ environment: 'sandbox', apiKey: SANDBOX_KEY });
  const webhookSink = startMockPicPeakWebhookSink();
  const prodigi = await prodigiMock.start();
  const sink = await webhookSink.start();

  const webhookRelay = createWebhookRelay({ maxAttempts: 1 });
  const baseTenant = loadSingleTenantConfig({
    LAB_PROVIDER: 'prodigi',
    LAB_MODE: 'test',
    PRODIGI_API_KEY: SANDBOX_KEY,
    OUTBOUND_SECRET,
    WEBHOOK_SECRET,
    PICPEAK_CONNECTION_ID: CONNECTION_ID,
    PICPEAK_WEBHOOK_URL: sink.url,
    API_BASE_URL_OVERRIDE: prodigi.baseUrl
  });

  try {
    // Disabled when POLL_INTERVAL_SECONDS=0 (default).
    const disabled = createStatusPoller({
      tenantConfig: baseTenant,
      webhookRelay,
      fetchStatuses: () => listProdigiSubmissionStatuses(baseTenant)
    });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.start(), false);

    // Seed one order in mockProdigiServer.
    const submissionId = crypto.randomUUID();
    const adapter = createProdigiAdapter();
    await adapter.createSubmission(
      baseTenant,
      makeSubmissionReq('https://studio.example/art.jpg', { submissionId }),
      { idempotencyKey: 'idem-m3-poller-seed-0001' }
    );

    const activeTenant = { ...baseTenant, pollIntervalSeconds: 60 };
    const poller = createStatusPoller({
      tenantConfig: activeTenant,
      webhookRelay,
      fetchStatuses: () => listProdigiSubmissionStatuses(activeTenant),
      logger: { info() {}, error() {} }
    });
    assert.equal(poller.enabled, true);

    // First failure must NOT record fingerprint so next tick retries.
    webhookSink.setResponsePlan([500]);
    const failedTick = await poller.pollOnce();
    assert.equal(failedTick.pushed, 0);
    assert.equal(failedTick.failed, 1);
    assert.equal(poller.trackedCount, 0);

    // Next tick succeeds and pushes 1 event.
    const tick1 = await poller.pollOnce();
    assert.equal(tick1.checked, 1);
    assert.equal(tick1.pushed, 1);
    assert.equal(webhookSink.received.length, 1);

    // Unchanged state is deduplicated.
    const tick2 = await poller.pollOnce();
    assert.equal(tick2.checked, 1);
    assert.equal(tick2.pushed, 0);
    assert.equal(webhookSink.received.length, 1);

    // Order cancellation changes fingerprint -> pushes updated event.
    await adapter.cancelSubmission(baseTenant, submissionId);
    const tick3 = await poller.pollOnce();
    assert.equal(tick3.pushed, 1);
    assert.equal(webhookSink.received.length, 2);
    assert.equal(webhookSink.received[1].envelope.type, 'cancellation.confirmed');

    // start() / stop() lifecycle; stopped poller skips subsequent pollOnce().
    assert.equal(poller.start(), true);
    assert.equal(poller.stop(), true);
    assert.equal(poller.stop(), false);
    const afterStop = await poller.pollOnce();
    assert.equal(afterStop.skipped, true);

    // Direct sanity check of buildWebhookEnvelope helper.
    const env = buildWebhookEnvelope({
      tenantConfig: activeTenant,
      submissionId,
      statusResponse: {
        status: 'accepted',
        rawProviderStatus: 'InProgress',
        externalOrders: [],
        shipments: [],
        updatedAt: '2026-12-23T12:00:00.000Z'
      }
    });
    assert.equal(validateWebhookEvent(env).submissionId, submissionId);
  } finally {
    await sink.close();
    await prodigi.close();
  }
});
