'use strict';

const http = require('node:http');

const DEFAULT_KNOWN_SKUS = Object.freeze({
  'GLOBAL-PAP-4X6': 3.0,
  'GLOBAL-PAP-5X7': 4.5,
  'GLOBAL-PAP-8X10': 9.25,
  'GLOBAL-FAP-12X18': 18.75,
  'PRINT-10X15-LUSTRE': 4.5
});

const DEFAULT_SUPPORTED_COUNTRIES = Object.freeze([
  'IE', 'DE', 'GB', 'FR', 'NL', 'BE', 'ES', 'IT', 'AT', 'US'
]);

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

function formatAmount(value) {
  return value.toFixed(2);
}

/**
 * Deterministic mock Prodigi API v5 HTTP server for unit/integration/conformance tests.
 * Models `/v5/quotes/order`, `/v5/orders`, `/v5/orders/{id}`, and `/v5/orders/{id}:cancel`.
 */
function createMockProdigiServer(options = {}) {
  const environment = options.environment || 'sandbox';
  const expectedApiKey = options.apiKey || (environment === 'live' ? 'live_mock_key' : 'sandbox_mock_key');
  const knownSkus = new Map(Object.entries(options.knownSkus || DEFAULT_KNOWN_SKUS));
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

  function buildOrderFromCreate(body) {
    orderCounter += 1;
    const orderId = `ord_v5_${environment}_${String(orderCounter).padStart(4, '0')}`;
    const nowIso = '2026-12-23T14:40:00.123456Z';

    const items = (body.items || []).map((item, idx) => {
      itemCounter += 1;
      const sku = item.catalogueVariantId || item.sku;
      return {
        id: `itm_v5_${itemCounter}`,
        merchantReference: item.merchantReference !== undefined ? String(item.merchantReference) : String(idx),
        sku,
        catalogueVariantId: sku,
        quantity: item.quantity || item.copies || 1,
        sizing: item.sizing || 'fillPrintArea',
        status: scenario === 'awaiting_assets' ? 'pending' : 'in_production',
        assets: item.assets || []
      };
    });

    const isAwaiting = scenario === 'awaiting_assets';
    const isMultiShip = scenario === 'multi_shipment';
    const isAlreadyShipped = scenario === 'already_shipped';
    const isInsecureUrl = scenario === 'insecure_tracking_url';
    const isCancelUnavailable = scenario === 'cancel_unavailable';

    const shipments = [];
    let status = isAwaiting ? 'pending_submission' : 'in_progress';
    if (isMultiShip && items.length >= 1) {
      shipments.push({
        id: `shp_${orderCounter}_1`,
        carrier: { name: 'DHL Express', service: 'Express' },
        tracking: {
          number: 'DHL-TRACK-001',
          url: isInsecureUrl
            ? 'http://insecure.tracking.example/DHL-TRACK-001'
            : 'https://tracking.example/DHL-TRACK-001'
        },
        dispatchDate: '2026-12-23T14:00:00Z',
        status: 'Shipped',
        items: [{ itemId: items[0].id, quantity: Math.max(1, Math.min(1, items[0].quantity)) }]
      });
      if (items.length === 1 && items[0].quantity === 1) {
        status = 'complete';
      }
    } else if (isAlreadyShipped && items.length >= 1) {
      status = 'complete';
      shipments.push({
        id: `shp_${orderCounter}_1`,
        carrier: { name: 'DPD', service: 'Tracked' },
        tracking: {
          number: 'DPD-TRACK-999',
          url: 'https://tracking.example/DPD-TRACK-999'
        },
        dispatchDate: '2026-12-23T15:00:00Z',
        deliveredDate: '2026-12-24T10:00:00Z',
        status: 'Delivered',
        items: items.map((it) => ({ itemId: it.id, quantity: it.quantity }))
      });
    } else if (isInsecureUrl && items.length >= 1) {
      shipments.push({
        id: `shp_${orderCounter}_1`,
        carrier: { name: 'Royal Mail', service: 'Tracked' },
        tracking: {
          number: 'RM-123',
          url: 'http://insecure.example/RM-123'
        },
        dispatchDate: '2026-12-23T14:00:00Z',
        status: 'Shipped',
        items: items.map((it) => ({ itemId: it.id, quantity: it.quantity }))
      });
    }

    const allowedActions = isCancelUnavailable
      ? ['view']
      : (isAlreadyShipped ? [] : ['update', 'cancel']);

    return {
      id: orderId,
      createdAt: nowIso,
      updatedAt: nowIso,
      merchantReference: body.merchantReference,
      shippingMethod: body.shippingMethod,
      recipient: body.recipient,
      status,
      allowedActions,
      items,
      shipments,
      issues: []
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
        return sendJson(res, 400, { type: 'invalid_request', message: 'Invalid JSON body' });
      }
    }

    const apiKeyHeader = req.headers['x-api-key'];
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      search: parsed.search,
      apiKeyPresent: Boolean(apiKeyHeader),
      idempotencyKey: req.headers['idempotency-key'] || null,
      body
    });

    if (apiKeyHeader !== expectedApiKey) {
      return sendJson(res, 401, {
        type: 'unauthorized',
        message: 'X-API-Key is not recognised.'
      });
    }

    if (scenario === 'server_error') {
      return sendJson(res, 500, {
        type: 'internal_error',
        message: `Internal failure echoing ${expectedApiKey}`
      });
    }

    // GET /v5/orders
    if (req.method === 'GET' && parsed.pathname === '/v5/orders') {
      const merchantRef = parsed.searchParams.get('merchantReference');
      const limitRaw = parsed.searchParams.get('limit');
      let data;
      if (merchantRef) {
        const order = ordersByMerchantRef.get(merchantRef);
        data = order ? [order] : [];
      } else {
        data = Array.from(ordersById.values());
        if (limitRaw !== null) {
          data = data.slice(0, Math.max(0, Number(limitRaw) || 0));
        }
      }
      return sendJson(res, 200, { data });
    }

    // POST /v5/orders/:id:cancel
    const cancelMatch = /^\/v5\/orders\/([^/:]+):cancel$/.exec(parsed.pathname);
    if (req.method === 'POST' && cancelMatch) {
      const order = ordersById.get(decodeURIComponent(cancelMatch[1]));
      if (!order) {
        return sendJson(res, 404, { type: 'not_found', message: 'Order not found' });
      }
      if (order.status === 'complete' || (order.allowedActions.length > 0 && !order.allowedActions.includes('cancel'))) {
        return sendJson(res, 409, {
          type: 'conflict',
          message: 'Order can no longer be cancelled'
        });
      }
      if (scenario === 'cancel_pending') {
        order.allowedActions = ['view'];
        order.status = 'cancel_pending';
        return sendJson(res, 200, { data: order });
      }
      order.status = 'cancelled';
      order.allowedActions = [];
      return sendJson(res, 200, { data: order });
    }

    // GET /v5/orders/:id
    const getOrderMatch = /^\/v5\/orders\/([^/]+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && getOrderMatch) {
      const order = ordersById.get(decodeURIComponent(getOrderMatch[1]));
      if (!order) {
        return sendJson(res, 404, { type: 'not_found', message: 'Order not found' });
      }
      return sendJson(res, 200, { data: order });
    }

    // POST /v5/quotes/order
    if (req.method === 'POST' && parsed.pathname === '/v5/quotes/order') {
      const country = body?.shippingAddress?.countryCode;
      if (!supportedCountries.has(country)) {
        return sendJson(res, 400, {
          type: 'validation_error',
          message: 'The quote request is invalid.',
          issues: [{ code: 'invalid_country', field: 'shippingAddress.countryCode', message: `Unsupported destination country "${country}"`, severity: 'error' }]
        });
      }
      let itemsSum = 0;
      for (const item of body?.items || []) {
        const sku = item.catalogueVariantId || item.sku;
        const unit = knownSkus.get(sku);
        if (unit === undefined) {
          return sendJson(res, 400, {
            type: 'validation_error',
            message: 'The quote request is invalid.',
            issues: [{ code: 'invalid_enum_value', field: 'items[0].catalogueVariantId', message: `No product was found for this catalogue variant (${sku}).`, severity: 'error' }]
          });
        }
        itemsSum += unit * (item.quantity || 1);
      }
      const shipping = body?.shippingMethod === 'Express' ? 9.5 : 4.25;
      const currency = body?.currency || 'EUR';
      const data = {
        items: { amount: formatAmount(itemsSum), currency },
        shipping: { amount: formatAmount(shipping), currency }
      };
      if (scenario !== 'omit_tax') {
        const tax = Number(((itemsSum + shipping) * 0.23).toFixed(2));
        data.tax = { amount: formatAmount(tax), currency };
        data.total = { amount: formatAmount(itemsSum + shipping + tax), currency };
      }
      data.shippingOptions = [{
        method: body?.shippingMethod || 'Standard',
        items: data.items,
        shipping: data.shipping,
        ...(data.tax ? { tax: data.tax } : {}),
        ...(data.total ? { total: data.total } : {})
      }];
      return sendJson(res, 200, { data });
    }

    // POST /v5/orders
    if (req.method === 'POST' && parsed.pathname === '/v5/orders') {
      if (scenario === 'validation_failed') {
        return sendJson(res, 400, {
          type: 'validation_error',
          message: 'The order request is invalid.',
          issues: [{ code: 'invalid_sku', field: 'items[0].catalogueVariantId', message: `Unknown SKU "${body?.items?.[0]?.catalogueVariantId || ''}"`, severity: 'error' }]
        });
      }
      if (!supportedCountries.has(body?.recipient?.address?.countryCode)) {
        return sendJson(res, 400, {
          type: 'validation_error',
          message: 'Unsupported destination country',
          issues: [{ code: 'invalid_country', field: 'recipient.address.countryCode', message: 'Unsupported destination country', severity: 'error' }]
        });
      }
      for (const item of body?.items || []) {
        const sku = item.catalogueVariantId || item.sku;
        if (!knownSkus.has(sku)) {
          return sendJson(res, 400, {
            type: 'validation_error',
            message: 'Unknown SKU',
            issues: [{ code: 'invalid_sku', field: 'items[].catalogueVariantId', message: `Unknown SKU "${sku}"`, severity: 'error' }]
          });
        }
      }

      const idemKey = req.headers['idempotency-key'];
      if (idemKey && ordersByIdempotencyKey.has(idemKey)) {
        return sendJson(res, 202, { data: ordersByIdempotencyKey.get(idemKey) });
      }

      const order = buildOrderFromCreate(body);
      ordersById.set(order.id, order);
      if (order.merchantReference) ordersByMerchantRef.set(order.merchantReference, order);
      if (idemKey) ordersByIdempotencyKey.set(idemKey, order);

      return sendJson(res, 202, { data: order });
    }

    return sendJson(res, 404, { type: 'not_found', message: `Unhandled ${req.method} ${parsed.pathname}` });
  }

  return {
    environment,
    expectedApiKey,
    requests,
    ordersById,
    setScenario,
    reset,
    async start() {
      server = http.createServer((req, res) => {
        handleRequest(req, res).catch((err) => {
          sendJson(res, 500, { type: 'internal_error', message: err?.message || 'mock error' });
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return {
        baseUrl: `http://127.0.0.1:${server.address().port}/v5`,
        close: () => new Promise((resolve) => server.close(resolve))
      };
    }
  };
}

module.exports = {
  DEFAULT_KNOWN_SKUS,
  DEFAULT_SUPPORTED_COUNTRIES,
  createMockProdigiServer
};
