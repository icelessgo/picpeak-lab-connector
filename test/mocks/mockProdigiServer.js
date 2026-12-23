'use strict';

const http = require('node:http');

const DEFAULT_KNOWN_SKUS = Object.freeze({
  'GLOBAL-PAP-4X6': 4.5,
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
 * Deterministic mock Prodigi v4 HTTP server for unit/integration/conformance tests.
 *
 * @param {{
 *   environment?: 'sandbox'|'live',
 *   apiKey?: string,
 *   knownSkus?: Record<string, number>,
 *   supportedCountries?: string[],
 *   scenario?: string
 * }} [options]
 */
function createMockProdigiServer(options = {}) {
  const environment = options.environment || 'sandbox';
  const expectedApiKey = options.apiKey || (environment === 'live' ? 'live-key-secret' : 'sandbox-key-secret');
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
    const orderId = `ord_mock_${environment}_${String(orderCounter).padStart(4, '0')}`;
    const nowIso = '2026-12-23T12:00:00.123456Z';

    const items = (body.items || []).map((item, idx) => {
      itemCounter += 1;
      return {
        id: `itm_mock_${itemCounter}`,
        merchantReference: item.merchantReference !== undefined ? String(item.merchantReference) : String(idx),
        sku: item.sku,
        copies: item.copies || 1,
        sizing: item.sizing || 'fillPrintArea',
        status: scenario === 'awaiting_assets' ? 'AwaitingAssets' : 'InProgress',
        assets: item.assets || []
      };
    });

    const isAwaiting = scenario === 'awaiting_assets';
    const isMultiShip = scenario === 'multi_shipment';
    const isAlreadyShipped = scenario === 'already_shipped';
    const isInsecureUrl = scenario === 'insecure_tracking_url';
    const isCancelUnavailable = scenario === 'cancel_unavailable';

    const shipments = [];
    let stage = 'InProgress';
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
        items: [{ itemId: items[0].id, quantity: Math.max(1, Math.min(1, items[0].copies)) }]
      });
      if (items.length === 1 && items[0].copies === 1) {
        stage = 'Complete';
      }
    } else if (isAlreadyShipped && items.length >= 1) {
      stage = 'Complete';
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
        items: items.map((it) => ({ itemId: it.id, quantity: it.copies }))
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
        items: items.map((it) => ({ itemId: it.id, quantity: it.copies }))
      });
    }

    const order = {
      id: orderId,
      created: nowIso,
      lastUpdated: nowIso,
      merchantReference: body.merchantReference,
      shippingMethod: body.shippingMethod,
      recipient: body.recipient,
      status: {
        stage,
        details: {
          downloadAssets: isAwaiting ? 'InProgress' : 'Complete',
          allocateProductionLocation: isAwaiting ? 'NotStarted' : 'Complete',
          printReadyAssetsPrepared: isAwaiting ? 'NotStarted' : 'Complete',
          inProduction: isAwaiting ? 'NotStarted' : (stage === 'Complete' ? 'Complete' : 'InProgress'),
          shipping: shipments.length > 0 ? 'InProgress' : 'NotStarted'
        },
        issues: []
      },
      actions: {
        cancel: {
          isAvailable: isCancelUnavailable || isAlreadyShipped ? 'No' : 'Yes'
        }
      },
      items,
      shipments
    };

    return order;
  }

  async function handleRequest(req, res) {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const rawBody = await readBody(req);
    let body = null;
    if (rawBody.trim().length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return sendJson(res, 400, { outcome: 'ValidationFailed', message: 'Invalid JSON body' });
      }
    }

    const apiKeyHeader = req.headers['x-api-key'];
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      search: parsed.search,
      apiKeyPresent: Boolean(apiKeyHeader),
      body
    });

    if (apiKeyHeader !== expectedApiKey) {
      return sendJson(res, 401, {
        outcome: 'Unauthorized',
        message: 'Invalid API key'
      });
    }

    if (scenario === 'server_error') {
      return sendJson(res, 500, {
        outcome: 'Failure',
        message: `Internal failure echoing ${expectedApiKey}`
      });
    }

    // GET /v4.0/Orders
    if (req.method === 'GET' && parsed.pathname === '/v4.0/Orders') {
      const merchantRef = parsed.searchParams.get('merchantReference');
      const topRaw = parsed.searchParams.get('top');
      let orders;
      if (merchantRef) {
        const order = ordersByMerchantRef.get(merchantRef);
        orders = order ? [order] : [];
      } else {
        orders = Array.from(ordersById.values());
        if (topRaw !== null) {
          const top = Math.max(0, Number(topRaw) || 0);
          orders = orders.slice(0, top);
        }
      }
      return sendJson(res, 200, { outcome: 'Ok', orders });
    }

    // GET /v4.0/Orders/:id
    const getOrderMatch = /^\/v4\.0\/Orders\/([^/]+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && getOrderMatch) {
      const order = ordersById.get(decodeURIComponent(getOrderMatch[1]));
      if (!order) {
        return sendJson(res, 404, { outcome: 'NotFound', message: 'Order not found' });
      }
      return sendJson(res, 200, { outcome: 'Ok', order });
    }

    // POST /v4.0/Orders/:id/actions/cancel
    const cancelMatch = /^\/v4\.0\/Orders\/([^/]+)\/actions\/cancel$/.exec(parsed.pathname);
    if (req.method === 'POST' && cancelMatch) {
      const order = ordersById.get(decodeURIComponent(cancelMatch[1]));
      if (!order) {
        return sendJson(res, 404, { outcome: 'NotFound', message: 'Order not found' });
      }
      if (order.actions.cancel.isAvailable === 'No' || order.status.stage === 'Complete') {
        return sendJson(res, 409, {
          outcome: 'NotAvailable',
          message: 'Order can no longer be cancelled'
        });
      }
      if (scenario === 'cancel_pending') {
        order.actions.cancel.isAvailable = 'No';
        return sendJson(res, 200, {
          outcome: 'Accepted',
          order
        });
      }
      order.status.stage = 'Cancelled';
      order.actions.cancel.isAvailable = 'No';
      return sendJson(res, 200, {
        outcome: 'Cancelled',
        order
      });
    }

    // POST /v4.0/Quotes
    if (req.method === 'POST' && parsed.pathname === '/v4.0/Quotes') {
      if (!supportedCountries.has(body?.destinationCountryCode)) {
        return sendJson(res, 400, {
          outcome: 'ValidationFailed',
          failures: {
            destinationCountryCode: [`Unsupported destination country "${body?.destinationCountryCode}"`]
          }
        });
      }
      let itemsSum = 0;
      for (const item of body?.items || []) {
        const unit = knownSkus.get(item.sku);
        if (unit === undefined) {
          return sendJson(res, 400, {
            outcome: 'ValidationFailed',
            failures: {
              items: [`Unknown SKU "${item.sku}"`]
            }
          });
        }
        itemsSum += unit * (item.copies || 1);
      }
      const shipping = body?.shippingMethod === 'Express' ? 9.5 : 4.25;
      const currency = body?.currencyCode || 'EUR';
      const costSummary = {
        items: { amount: formatAmount(itemsSum), currency },
        shipping: { amount: formatAmount(shipping), currency }
      };
      if (scenario !== 'omit_tax') {
        const tax = Number(((itemsSum + shipping) * 0.23).toFixed(2));
        costSummary.totalTax = { amount: formatAmount(tax), currency };
        costSummary.totalCost = { amount: formatAmount(itemsSum + shipping + tax), currency };
      }
      return sendJson(res, 200, {
        creationSummary: { outcome: 'Created' },
        quotes: [
          {
            shipmentMethod: body?.shippingMethod || 'Standard',
            costSummary
          }
        ]
      });
    }

    // POST /v4.0/Orders
    if (req.method === 'POST' && parsed.pathname === '/v4.0/Orders') {
      if (scenario === 'validation_failed') {
        return sendJson(res, 400, {
          outcome: 'ValidationFailed',
          failures: {
            items: [`Unknown SKU "${body?.items?.[0]?.sku || ''}"`]
          }
        });
      }
      if (!supportedCountries.has(body?.recipient?.address?.countryCode)) {
        return sendJson(res, 400, {
          outcome: 'ValidationFailed',
          failures: {
            'recipient.address.countryCode': ['Unsupported destination country']
          }
        });
      }
      for (const item of body?.items || []) {
        if (!knownSkus.has(item.sku)) {
          return sendJson(res, 400, {
            outcome: 'ValidationFailed',
            failures: {
              items: [`Unknown SKU "${item.sku}"`]
            }
          });
        }
      }

      if (body?.idempotencyKey && ordersByIdempotencyKey.has(body.idempotencyKey)) {
        const existing = ordersByIdempotencyKey.get(body.idempotencyKey);
        return sendJson(res, 200, { outcome: 'Idempotent', order: existing });
      }

      const order = buildOrderFromCreate(body);
      ordersById.set(order.id, order);
      if (order.merchantReference) {
        ordersByMerchantRef.set(order.merchantReference, order);
      }
      if (body?.idempotencyKey) {
        ordersByIdempotencyKey.set(body.idempotencyKey, order);
      }

      return sendJson(res, 200, {
        outcome: scenario === 'awaiting_assets' ? 'CreatedWithIssues' : 'Created',
        order
      });
    }

    return sendJson(res, 404, { outcome: 'NotFound', message: `Unhandled ${req.method} ${parsed.pathname}` });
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
          sendJson(res, 500, { outcome: 'Failure', message: err?.message || 'mock error' });
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      return {
        baseUrl: `http://127.0.0.1:${addr.port}/v4.0`,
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
