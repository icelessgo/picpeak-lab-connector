'use strict';

const http = require('node:http');

const DEFAULT_KNOWN_PRODUCTS = Object.freeze({
  'photo-print': 1.25,
  'fine-art-print': 6.5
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

function sendJson(res, statusCode, payload, contentType = 'application/json; charset=utf-8') {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'content-type': contentType,
    'content-length': body.length
  });
  res.end(body);
}

/**
 * Deterministic mock WHCC Fulfillment API (`2026-10`) HTTP server.
 * Models `/v1/fulfillment/account`, `/v1/commerce/configured-products`,
 * `/v1/commerce/submissions/calculate`, `/v1/commerce/submissions`,
 * `/v1/fulfillment/orders/{id}`, and two-step cancellation (`cancel-actions` -> `cancellation`).
 */
function createMockWhccServer(options = {}) {
  const environment = options.environment || 'sandbox';
  const expectedToken = options.apiKey || (environment === 'live' ? 'sk_live_whcc_mock' : 'sk_test_whcc_mock');
  const knownProducts = new Map(Object.entries(options.knownProducts || DEFAULT_KNOWN_PRODUCTS));
  const supportedCountries = new Set(options.supportedCountries || DEFAULT_SUPPORTED_COUNTRIES);

  let scenario = options.scenario || 'clean';
  let cpCounter = 0;
  let subCounter = 0;
  let orderCounter = 0;
  const configuredProducts = new Map();
  const submissionsById = new Map();
  const submissionsByRef = new Map();
  const submissionsByIdemKey = new Map();
  const ordersById = new Map();
  const cancelTokens = new Map();
  const requests = [];
  let server = null;

  function setScenario(next) {
    scenario = next;
  }

  function reset() {
    cpCounter = 0;
    subCounter = 0;
    orderCounter = 0;
    configuredProducts.clear();
    submissionsById.clear();
    submissionsByRef.clear();
    submissionsByIdemKey.clear();
    ordersById.clear();
    cancelTokens.clear();
    requests.length = 0;
    scenario = options.scenario || 'clean';
  }

  async function handleRequest(req, res) {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    const rawBody = await readBody(req);
    let body = null;
    if (rawBody.trim().length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return sendJson(res, 400, { title: 'Invalid JSON body', status: 400 }, 'application/problem+json');
      }
    }

    const authHeader = req.headers.authorization || '';
    requests.push({
      method: req.method,
      pathname: parsed.pathname,
      search: parsed.search,
      apiVersion: req.headers['whcc-api-version'] || null,
      idempotencyKey: req.headers['idempotency-key'] || null,
      body
    });

    if (authHeader !== `Bearer ${expectedToken}`) {
      return sendJson(res, 401, { title: 'Unauthorized', status: 401 }, 'application/problem+json');
    }

    if (scenario === 'server_error') {
      return sendJson(res, 500, {
        title: 'Internal Error',
        detail: `WHCC failure echoing ${expectedToken}`,
        status: 500
      }, 'application/problem+json');
    }

    // GET /api/v1/fulfillment/account
    if (req.method === 'GET' && parsed.pathname === '/api/v1/fulfillment/account') {
      return sendJson(res, 200, {
        id: 'ACCT_MOCK_001',
        accountId: `whcc_${environment}`,
        brand: 'WHCC',
        name: 'Mock Studio'
      });
    }

    // POST /api/v1/commerce/configured-products
    if (req.method === 'POST' && parsed.pathname === '/api/v1/commerce/configured-products') {
      const items = [];
      let total = 0;
      for (const cpReq of body?.configuredProducts || []) {
        const unit = knownProducts.get(cpReq.productId);
        if (unit === undefined) {
          return sendJson(res, 400, {
            title: 'Your request parameters didn\'t validate.',
            status: 400,
            invalidParams: [{ name: 'productId', reason: `Unknown productId "${cpReq.productId}"` }]
          }, 'application/problem+json');
        }
        cpCounter += 1;
        const cpId = `CF_mock${String(cpCounter).padStart(20, '0')}`;
        const qty = cpReq.selections?.quantity || 1;
        const lineTotal = Number((unit * qty).toFixed(2));
        total += lineTotal;
        const record = {
          configuredProductId: cpId,
          productId: cpReq.productId,
          quantity: qty,
          unitPrice: { value: unit.toFixed(2), code: 'USD' },
          totalPrice: { value: lineTotal.toFixed(2), code: 'USD' },
          status: 'ready'
        };
        configuredProducts.set(cpId, record);
        items.push(record);
      }
      return sendJson(res, 201, {
        items,
        totalPrice: { value: total.toFixed(2), code: 'USD' }
      });
    }

    // POST /api/v1/commerce/submissions/calculate
    if (req.method === 'POST' && parsed.pathname === '/api/v1/commerce/submissions/calculate') {
      if (body?.shipping?.address?.country && !supportedCountries.has(body.shipping.address.country)) {
        return sendJson(res, 400, {
          title: 'Your request parameters didn\'t validate.',
          status: 400,
          invalidParams: [{ name: 'shipping.address.country', reason: `Unsupported country "${body.shipping.address.country}"` }]
        }, 'application/problem+json');
      }

      let productTotal = 0;
      for (const item of body?.items || []) {
        const cp = configuredProducts.get(item.configuredProductId);
        if (!cp) {
          return sendJson(res, 400, {
            title: 'Unknown configuredProductId',
            status: 400,
            invalidParams: [{ name: 'items', reason: `Unknown product "${item.configuredProductId}"` }]
          }, 'application/problem+json');
        }
        productTotal += Number(cp.unitPrice.value) * (item.quantity || cp.quantity || 1);
      }

      const shipping = body?.shipping?.priority === 'dropship_expedited' ? 14.5 : 9.95;
      const subtotals = {
        product: { value: productTotal.toFixed(2), code: 'USD' },
        shipping: { value: shipping.toFixed(2), code: 'USD' }
      };
      let totalValue = productTotal + shipping;
      if (scenario !== 'omit_tax') {
        const tax = Number(((productTotal + shipping) * 0.08125).toFixed(2));
        subtotals.salesTax = { value: tax.toFixed(2), code: 'USD', isExempt: false };
        totalValue += tax;
      }

      return sendJson(res, 200, {
        accountId: `whcc_${environment}`,
        totalPrice: {
          value: totalValue.toFixed(2),
          code: 'USD',
          total: { value: (productTotal + shipping).toFixed(2), code: 'USD' },
          subtotals
        },
        validation: { isValidForSubmit: true, isValidDiscount: null }
      });
    }

    // POST /api/v1/commerce/submissions
    if (req.method === 'POST' && parsed.pathname === '/api/v1/commerce/submissions') {
      if (scenario === 'validation_failed') {
        return sendJson(res, 400, {
          title: 'Validation failed',
          status: 400,
          invalidParams: [{ name: 'shipping.address.zip', reason: 'Invalid postal code' }]
        }, 'application/problem+json');
      }
      if (body?.shipping?.address?.country && !supportedCountries.has(body.shipping.address.country)) {
        return sendJson(res, 400, {
          title: 'Invalid address',
          status: 400,
          invalidParams: [{ name: 'shipping.address.country', reason: 'Unsupported country' }]
        }, 'application/problem+json');
      }
      const idemKey = req.headers['idempotency-key'];
      if (idemKey && submissionsByIdemKey.has(idemKey)) {
        return sendJson(res, 202, submissionsByIdemKey.get(idemKey));
      }

      subCounter += 1;
      const subId = `SUB_mock_${environment}_${String(subCounter).padStart(4, '0')}`;
      const nowIso = '2026-12-23T14:30:00.123456Z';
      const isQueued = scenario === 'queued';
      const isMultiShip = scenario === 'multi_order';
      const isAlreadyShipped = scenario === 'already_shipped';
      const isInsecureUrl = scenario === 'insecure_tracking_url';
      const isCancelUnavail = scenario === 'cancel_unavailable';

      const orders = [];
      if (!isQueued) {
        const orderCount = isMultiShip ? 2 : 1;
        for (let i = 0; i < orderCount; i += 1) {
          orderCounter += 1;
          const orderId = `FO_mock_${String(orderCounter).padStart(4, '0')}`;
          const shipped = isAlreadyShipped || (isMultiShip && i === 0) || isInsecureUrl;
          const shipments = shipped
            ? [{
                carrier: 'FedEx',
                trackingNumber: `794644790${orderCounter}`,
                trackingUrl: isInsecureUrl
                  ? `http://insecure.example/track/${orderCounter}`
                  : `https://www.fedex.com/fedextrack/?trknbr=794644790${orderCounter}`
              }]
            : [];
          const orderObj = {
            id: orderId,
            orderNumber: String(100000 + orderCounter),
            entry: subId,
            reference: body.reference,
            status: shipped ? 'order_shipped' : 'in_production',
            createdAt: nowIso,
            statusAt: nowIso,
            cancelEligibility: {
              eligible: !isAlreadyShipped && !isCancelUnavail,
              reason: isAlreadyShipped ? 'order_completed' : (isCancelUnavail ? 'past_cutoff' : null),
              status: isAlreadyShipped ? 'Shipped' : null,
              ineligibleAt: isAlreadyShipped || isCancelUnavail ? nowIso : null
            },
            shipments
          };
          ordersById.set(orderId, orderObj);
          orders.push({ id: orderId, orderNumber: orderObj.orderNumber, status: orderObj.status });
        }
      }

      const submission = {
        id: subId,
        reference: body.reference,
        status: isQueued ? 'submitting' : (isAlreadyShipped ? 'shipped' : 'placed'),
        createdAt: nowIso,
        updatedAt: nowIso,
        items: body.items || [],
        orders
      };
      submissionsById.set(subId, submission);
      if (submission.reference) submissionsByRef.set(submission.reference, submission);
      if (idemKey) submissionsByIdemKey.set(idemKey, submission);

      return sendJson(res, 202, submission);
    }

    // GET /api/v1/commerce/submissions
    if (req.method === 'GET' && parsed.pathname === '/api/v1/commerce/submissions') {
      const ref = parsed.searchParams.get('reference');
      const limitRaw = parsed.searchParams.get('limit');
      let list;
      if (ref) {
        const sub = submissionsByRef.get(ref);
        list = sub ? [sub] : [];
      } else {
        list = Array.from(submissionsById.values());
        if (limitRaw !== null) list = list.slice(0, Math.max(0, Number(limitRaw) || 0));
      }
      return sendJson(res, 200, { submissions: list, hasMore: false });
    }

    // GET /api/v1/commerce/submissions/:id
    const getSubMatch = /^\/api\/v1\/commerce\/submissions\/([^/]+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && getSubMatch) {
      const sub = submissionsById.get(decodeURIComponent(getSubMatch[1]));
      if (!sub) return sendJson(res, 404, { title: 'Not Found', status: 404 }, 'application/problem+json');
      return sendJson(res, 200, sub);
    }

    // GET /api/v1/fulfillment/orders/:id
    const getOrdMatch = /^\/api\/v1\/fulfillment\/orders\/([^/]+)$/.exec(parsed.pathname);
    if (req.method === 'GET' && getOrdMatch) {
      const order = ordersById.get(decodeURIComponent(getOrdMatch[1]));
      if (!order) return sendJson(res, 404, { title: 'Not Found', status: 404 }, 'application/problem+json');
      return sendJson(res, 200, order);
    }

    // POST /api/v1/fulfillment/orders/:id/cancel-actions
    const cancelActMatch = /^\/api\/v1\/fulfillment\/orders\/([^/]+)\/cancel-actions$/.exec(parsed.pathname);
    if (req.method === 'POST' && cancelActMatch) {
      const order = ordersById.get(decodeURIComponent(cancelActMatch[1]));
      if (!order) return sendJson(res, 404, { title: 'Not Found', status: 404 }, 'application/problem+json');
      const token = `ctok_${order.id}_${Date.now()}`;
      cancelTokens.set(token, order.id);
      return sendJson(res, 200, {
        token,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        cancelEligibility: order.cancelEligibility
      });
    }

    // POST /api/v1/fulfillment/orders/:id/cancellation
    const cancelExecMatch = /^\/api\/v1\/fulfillment\/orders\/([^/]+)\/cancellation$/.exec(parsed.pathname);
    if (req.method === 'POST' && cancelExecMatch) {
      const order = ordersById.get(decodeURIComponent(cancelExecMatch[1]));
      if (!order) return sendJson(res, 404, { title: 'Not Found', status: 404 }, 'application/problem+json');
      const token = body?.cancelToken;
      if (!token || cancelTokens.get(token) !== order.id) {
        return sendJson(res, 422, { title: 'Invalid cancel token', status: 422 }, 'application/problem+json');
      }
      cancelTokens.delete(token);
      if (scenario === 'cancel_pending') {
        order.cancelEligibility = { eligible: false, reason: 'cancel_requested', status: null, ineligibleAt: new Date().toISOString() };
        return sendJson(res, 200, { id: order.id, orderNumber: order.orderNumber, outcome: 'cancellation_requested' });
      }
      order.status = 'canceled';
      order.cancelEligibility = { eligible: false, reason: 'already_canceled', status: null, ineligibleAt: new Date().toISOString() };
      const sub = submissionsById.get(order.entry);
      if (sub) {
        sub.status = 'canceled';
        for (const o of sub.orders) {
          if (o.id === order.id) o.status = 'canceled';
        }
      }
      return sendJson(res, 200, { id: order.id, orderNumber: order.orderNumber, outcome: 'canceled' });
    }

    return sendJson(res, 404, { title: `Unhandled ${req.method} ${parsed.pathname}`, status: 404 }, 'application/problem+json');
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
          sendJson(res, 500, { title: err?.message || 'mock error', status: 500 }, 'application/problem+json');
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
