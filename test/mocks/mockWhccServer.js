'use strict';

const http = require('node:http');

const DEFAULT_KNOWN_PRODUCTS = Object.freeze({
  'WHCC-PHOTO-4X6': 1.75,
  'WHCC-PHOTO-5X7': 2.5,
  'WHCC-PHOTO-8X10': 5.25
});

const DEFAULT_SUPPORTED_COUNTRIES = Object.freeze(['US', 'CA', 'GB', 'IE', 'DE']);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length
  });
  res.end(body);
}

/**
 * Deterministic mock WHCC Order Submit HTTP server for unit/integration tests.
 *
 * @param {{
 *   environment?: 'sandbox'|'live',
 *   apiKey?: string,
 *   knownProducts?: Record<string, number>,
 *   supportedCountries?: string[],
 *   scenario?: string
 * }} [options]
 */
function createMockWhccServer(options = {}) {
  const environment = options.environment || 'sandbox';
  const expectedToken = options.apiKey || (environment === 'live' ? 'whcc-live-token' : 'whcc-sandbox-token');
  const knownProducts = new Map(Object.entries(options.knownProducts || DEFAULT_KNOWN_PRODUCTS));
  const supportedCountries = new Set(options.supportedCountries || DEFAULT_SUPPORTED_COUNTRIES);

  let scenario = options.scenario || 'clean';
  let orderCounter = 0;
  let itemCounter = 0;
  const ordersById = new Map();
  const ordersByMerchantRef = new Map();
  const ordersByIdempotencyKey = new Map();
  const requests = [];
  let server = null;

  function setScenario(next) {
    scenario = next;
  }

  function reset() {
    orderCounter = 0;
    itemCounter = 0;
    ordersById.clear();
    ordersByMerchantRef.clear();
    ordersByIdempotencyKey.clear();
    requests.length = 0;
    scenario = options.scenario || 'clean';
  }

  function buildOrder(body) {
    orderCounter += 1;
    const orderId = `whcc_${environment}_${String(orderCounter).padStart(4, '0')}`;
    const nowIso = '2026-12-23T13:30:00.123456Z';

    const orderItems = (body.orderItems || []).map((item, idx) => {
      itemCounter += 1;
      return {
        id: `wi_${itemCounter}`,
        lineItemRef: item.lineItemRef !== undefined ? String(item.lineItemRef) : String(idx),
        productUID: item.productUID,
        quantity: item.quantity || 1,
        status: scenario === 'queued' ? 'awaiting_assets' : 'in_production'
      };
    });

    const packages = [];
    let status = scenario === 'queued' ? 'queued' : 'in_production';
    let canCancel = true;

    if (scenario === 'multi_package' && orderItems.length >= 1) {
      packages.push({
        packageId: `pkg_${orderCounter}_1`,
        carrier: 'UPS',
        trackingNumber: '1Z999AA10123456784',
        trackingUrl: 'https://tracking.example/ups/1Z999AA10123456784',
        shippedAt: '2026-12-23T14:00:00Z',
        status: 'Shipped',
        items: [{ itemId: orderItems[0].id, quantity: 1 }]
      });
    } else if (scenario === 'insecure_tracking_url' && orderItems.length >= 1) {
      packages.push({
        packageId: `pkg_${orderCounter}_1`,
        carrier: 'USPS',
        trackingNumber: '9400111899223',
        trackingUrl: 'http://insecure.example/usps/9400111899223',
        shippedAt: '2026-12-23T14:00:00Z',
        status: 'Shipped',
        items: orderItems.map((it) => ({ itemId: it.id, quantity: it.quantity }))
      });
    } else if (scenario === 'already_shipped' && orderItems.length >= 1) {
      status = 'shipped';
      canCancel = false;
      packages.push({
        packageId: `pkg_${orderCounter}_1`,
        carrier: 'FedEx',
        trackingNumber: '748900112233',
        trackingUrl: 'https://tracking.example/fedex/748900112233',
        shippedAt: '2026-12-23T14:00:00Z',
        deliveredAt: '2026-12-24T12:00:00Z',
        status: 'Delivered',
        items: orderItems.map((it) => ({ itemId: it.id, quantity: it.quantity }))
      });
    } else if (scenario === 'cancel_unavailable') {
      canCancel = false;
    }

    return {
      orderId,
      confirmationId: orderId,
      merchantReference: body.merchantReference,
      status,
      canCancel,
      createdAt: nowIso,
      updatedAt: nowIso,
      orderItems,
      packages
    };
  }

  async function handleRequest(req, res) {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const rawBody = await readBody(req);
    let body = null;
    if (rawBody.trim().length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return sendJson(res, 400, { message: 'Invalid JSON body' });
      }
    }

    const authHeader = req.headers.authorization || '';
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      search: parsed.search,
      hasBearerAuth: authHeader.startsWith('Bearer '),
      idempotencyKey: req.headers['idempotency-key'] || null,
      body
    });

    if (authHeader !== `Bearer ${expectedToken}`) {
      return sendJson(res, 401, { message: 'Unauthorized bearer token' });
    }

    if (scenario === 'server_error') {
      return sendJson(res, 500, { message: `WHCC internal failure echoing ${expectedToken}` });
    }

    // GET /api/Catalog
    if (req.method === 'GET' && parsed.pathname === '/api/Catalog') {
      return sendJson(res, 200, {
        categories: [],
        products: Array.from(knownProducts.keys()).map((productUID) => ({ productUID }))
      });
    }

    // GET /api/Order
    if (req.method === 'GET' && parsed.pathname === '/api/Order') {
      const ref = parsed.searchParams.get('merchantReference');
      const limitRaw = parsed.searchParams.get('limit');
      let orders;
      if (ref) {
        const order = ordersByMerchantRef.get(ref);
        orders = order ? [order] : [];
      } else {
        orders = Array.from(ordersById.values());
        if (limitRaw !== null) {
          orders = orders.slice(0, Math.max(0, Number(limitRaw) || 0));
        }
      }
      return sendJson(res, 200, { orders });
    }

    // GET /api/Order/:id
    const getMatch = /^\/api\/Order\/([^/]+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && getMatch) {
      const order = ordersById.get(decodeURIComponent(getMatch[1]));
      if (!order) {
        return sendJson(res, 404, { message: 'Order not found' });
      }
      return sendJson(res, 200, { order });
    }

    // POST /api/Order/:id/Cancel
    const cancelMatch = /^\/api\/Order\/([^/]+)\/Cancel$/.exec(parsed.pathname);
    if (req.method === 'POST' && cancelMatch) {
      const order = ordersById.get(decodeURIComponent(cancelMatch[1]));
      if (!order) {
        return sendJson(res, 404, { message: 'Order not found' });
      }
      if (!order.canCancel) {
        return sendJson(res, 409, { message: 'Order can no longer be cancelled' });
      }
      if (scenario === 'cancel_pending') {
        order.canCancel = false;
        return sendJson(res, 200, { order });
      }
      order.status = 'cancelled';
      order.canCancel = false;
      return sendJson(res, 200, { order });
    }

    // POST /api/Order/Quote
    if (req.method === 'POST' && parsed.pathname === '/api/Order/Quote') {
      if (!supportedCountries.has(body?.shipTo?.Country)) {
        return sendJson(res, 400, { message: `Unsupported country "${body?.shipTo?.Country}"` });
      }
      let subtotal = 0;
      for (const item of body?.orderItems || []) {
        const unit = knownProducts.get(item.productUID);
        if (unit === undefined) {
          return sendJson(res, 400, { message: `Unknown productUID "${item.productUID}"` });
        }
        subtotal += unit * (item.quantity || 1);
      }
      const shippingCost = body?.shippingMethod === 'Express' ? 14.5 : 5.95;
      const response = {
        currency: body?.currency || 'USD',
        subtotal: subtotal.toFixed(2),
        shippingCost: shippingCost.toFixed(2)
      };
      if (scenario !== 'omit_tax') {
        const tax = Number(((subtotal + shippingCost) * 0.08).toFixed(2));
        response.tax = tax.toFixed(2);
        response.total = (subtotal + shippingCost + tax).toFixed(2);
      }
      return sendJson(res, 200, response);
    }

    // POST /api/Order/Submit
    if (req.method === 'POST' && parsed.pathname === '/api/Order/Submit') {
      if (scenario === 'validation_failed') {
        return sendJson(res, 400, { message: `Unknown productUID "${body?.orderItems?.[0]?.productUID || ''}"` });
      }
      if (!supportedCountries.has(body?.shipTo?.Country)) {
        return sendJson(res, 400, { message: 'Unsupported shipTo country' });
      }
      for (const item of body?.orderItems || []) {
        if (!knownProducts.has(item.productUID)) {
          return sendJson(res, 400, { message: `Unknown productUID "${item.productUID}"` });
        }
      }
      const idemKey = body?.idempotencyKey || req.headers['idempotency-key'];
      if (idemKey && ordersByIdempotencyKey.has(idemKey)) {
        return sendJson(res, 200, { order: ordersByIdempotencyKey.get(idemKey) });
      }

      const order = buildOrder(body);
      ordersById.set(order.orderId, order);
      if (order.merchantReference) ordersByMerchantRef.set(order.merchantReference, order);
      if (idemKey) ordersByIdempotencyKey.set(idemKey, order);

      return sendJson(res, 200, { order });
    }

    return sendJson(res, 404, { message: `Unhandled ${req.method} ${parsed.pathname}` });
  }

  return {
    environment,
    expectedToken,
    requests,
    ordersById,
    setScenario,
    reset,
    async start() {
      server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          sendJson(res, 500, { message: err?.message || 'mock error' });
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return {
        baseUrl: `http://127.0.0.1:${server.address().port}/api`,
        close: () => new Promise((resolve) => server.close(resolve))
      };
    }
  };
}

module.exports = {
  DEFAULT_KNOWN_PRODUCTS,
  DEFAULT_SUPPORTED_COUNTRIES,
  createMockWhccServer
};
