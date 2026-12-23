'use strict';

const crypto = require('node:crypto');
const { ConnectorError } = require('../../contract/errors');
const { CONTRACT_VERSION } = require('../../contract/schema');
const { canonicalizeJson } = require('../../core/idempotencyCache');
const { redactSecret } = require('./client');

/**
 * WHCC Fulfillment API (`2026-10`) <-> `print-lab-connector/v1` mapper.
 * Grounded directly in WHCC's live OpenAPI spec (`GET /api/openapi.json`) and
 * live `POST /v1/commerce/configured-products` + `submissions/calculate` responses.
 */

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'
]);
const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'
]);

const QUOTE_TTL_MS = 15 * 60 * 1000;
const WHCC_MAX_IDEMPOTENCY_LEN = 100;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function getCurrencyMinorDigits(currency) {
  const code = String(currency || '').toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

/**
 * Exact BigInt major-unit decimal string -> integer minor units (half-up rounding).
 */
function majorToMinorUnits(amount, currency = 'USD') {
  const raw = typeof amount === 'number' && Number.isFinite(amount)
    ? String(amount)
    : typeof amount === 'string'
      ? amount.trim()
      : '';
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new ConnectorError(
      `Invalid monetary amount from WHCC: "${String(amount)}"`,
      502,
      'WHCC_INVALID_RESPONSE'
    );
  }
  const digits = getCurrencyMinorDigits(currency);
  const [intPart, fracPart = ''] = raw.split('.');
  const scale = 10n ** BigInt(digits);
  let minorBigInt = BigInt(intPart) * scale;

  if (digits > 0) {
    const padded = fracPart.padEnd(digits + 1, '0');
    const kept = BigInt(padded.slice(0, digits));
    const roundDigit = Number(padded[digits]);
    minorBigInt += roundDigit >= 5 ? kept + 1n : kept;
  } else if (fracPart.length > 0 && Number(fracPart[0]) >= 5) {
    minorBigInt += 1n;
  }

  if (minorBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ConnectorError('Monetary amount exceeds safe integer range', 502, 'WHCC_INVALID_RESPONSE');
  }
  return Number(minorBigInt);
}

function normalizeWhccIdempotencyKey(idempotencyKey) {
  if (idempotencyKey.length <= WHCC_MAX_IDEMPOTENCY_LEN && !idempotencyKey.startsWith('wh-')) {
    return idempotencyKey;
  }
  return `wh-${sha256Hex(idempotencyKey).slice(0, 64)}`;
}

function normalizeIsoTimestamp(value, fallbackIso) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return fallbackIso;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return fallbackIso;
  }
  return new Date(parsed).toISOString();
}

function sanitizeTrackingUrl(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return undefined;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password) return undefined;
  return trimmed;
}

/**
 * Maps `shippingServiceCode` into WHCC `2026-10` `{ type, priority? }`.
 * Integrations use `dropship` or `studio` families (`basic`/`flat_rate` are storefront-only).
 */
function parseWhccShipping(shippingServiceCode) {
  const code = String(shippingServiceCode || '').trim();
  if (!code || code === 'dropship') {
    return { type: 'dropship' };
  }
  if (code === 'studio') {
    return { type: 'studio' };
  }
  if (code.startsWith('studio_')) {
    return { type: 'studio', priority: code };
  }
  if (code.startsWith('dropship_')) {
    return { type: 'dropship', priority: code };
  }
  // Pass unknown codes through under dropship so WHCC validates and returns 400.
  return { type: 'dropship', priority: code };
}

/**
 * Maps a `print-lab-connector/v1` recipient into WHCC `Model130` address fields.
 */
function mapAddressToWhcc(recipient) {
  const addr = {
    name: recipient.name,
    addr1: recipient.line1,
    city: recipient.city,
    zip: recipient.postalCode,
    country: recipient.country
  };
  if (recipient.line2) addr.addr2 = recipient.line2;
  if (recipient.region) addr.state = recipient.region;
  if (recipient.phone) addr.phone = recipient.phone;
  if (recipient.email) addr.email = recipient.email;
  return addr;
}

/**
 * Maps `print-lab-connector/v1` items into WHCC `POST /v1/commerce/configured-products`.
 */
function mapItemsToConfiguredProducts(items, { resolvedArtwork = null, includeImages = false } = {}) {
  const artworkByIndex = new Map();
  if (Array.isArray(resolvedArtwork)) {
    for (const entry of resolvedArtwork) {
      if (entry && Number.isSafeInteger(entry.orderItemIndex) && typeof entry.url === 'string') {
        artworkByIndex.set(entry.orderItemIndex, entry.url);
      }
    }
  }

  return {
    configuredProducts: items.map((item) => {
      const selections = { quantity: item.quantity };
      const opts = item.externalOptions || {};
      for (const key of Object.keys(opts).sort()) {
        selections[key] = opts[key];
      }
      const entry = {
        productId: item.externalProductCode,
        selections
      };
      if (includeImages && item.artwork) {
        const assetUrl = artworkByIndex.get(item.orderItemIndex) || item.artwork.url;
        entry.images = [{ url: assetUrl }];
      }
      return entry;
    })
  };
}

/**
 * Builds the 8-key WHCC `POST /v1/commerce/submissions` (or `/calculate`) payload.
 * Any unrecognized root key is rejected with `400` by WHCC.
 */
function mapBasketPayloadToWhcc({ req, configuredProductIds }) {
  const shipping = parseWhccShipping(req.shippingServiceCode);
  if (req.recipient) {
    shipping.address = mapAddressToWhcc(req.recipient);
  }

  const payload = {
    items: req.items.map((item, idx) => ({
      configuredProductId: configuredProductIds[idx],
      quantity: item.quantity,
      metadata: {
        orderItemIndex: String(item.orderItemIndex)
      }
    })),
    shipping
  };
  if (req.submissionId) {
    payload.reference = req.submissionId;
  }
  return payload;
}

/**
 * Maps WHCC `POST /v1/commerce/submissions/calculate` response into `QuoteResponse`.
 * Per WHCC guidance `submission.pricing.value_includes_tax`:
 * `totalPrice.value` includes tax while `totalPrice.total.value` is pre-tax.
 */
function mapWhccCalculateResponseToV1(calcResp, quoteReq, { mode, nowMs = Date.now(), apiKey = '' }) {
  const totalPrice = calcResp?.totalPrice;
  const subtotals = totalPrice?.subtotals;
  if (!totalPrice || !subtotals?.product) {
    throw new ConnectorError(
      'WHCC calculate response is missing totalPrice.subtotals.product',
      502,
      'WHCC_INVALID_RESPONSE'
    );
  }

  const currency = String(
    totalPrice.code ||
    subtotals.product.code ||
    quoteReq.currencyHint ||
    'USD'
  ).toUpperCase();

  const itemsTotalMinor = majorToMinorUnits(subtotals.product.value, currency);
  const warnings = [];
  let isEstimate = false;

  let shippingMinor = 0;
  if (subtotals.shipping && subtotals.shipping.value !== undefined && subtotals.shipping.value !== null) {
    shippingMinor = majorToMinorUnits(subtotals.shipping.value, currency);
  } else {
    isEstimate = true;
    warnings.push('Shipping cost was omitted by WHCC; quote total is an estimate.');
  }

  let taxMinor = 0;
  if (subtotals.salesTax && subtotals.salesTax.value !== undefined && subtotals.salesTax.value !== null) {
    taxMinor = majorToMinorUnits(subtotals.salesTax.value, currency);
  } else {
    isEstimate = true;
    warnings.push('Sales tax was omitted by WHCC; quote total is an estimate excluding tax.');
  }

  if (subtotals.surcharges?.value && majorToMinorUnits(subtotals.surcharges.value, currency) > 0) {
    warnings.push(`WHCC applied surcharges of ${subtotals.surcharges.value} ${currency}.`);
  }

  const totalMinor = totalPrice.value !== undefined && totalPrice.value !== null
    ? majorToMinorUnits(totalPrice.value, currency)
    : itemsTotalMinor + shippingMinor + taxMinor;

  if (quoteReq.currencyHint && currency !== quoteReq.currencyHint) {
    warnings.push(`WHCC quoted in ${currency} instead of requested ${quoteReq.currencyHint}.`);
  }

  for (const item of calcResp.items || []) {
    for (const issue of item?.validationSummary || []) {
      if (issue?.level === 'error' && issue?.message) {
        const safeMsg = redactSecret(issue.message, apiKey).slice(0, 260);
        if (safeMsg) warnings.push(safeMsg);
      }
    }
  }

  const quoteFingerprint = sha256Hex(canonicalizeJson({
    mode,
    shippingServiceCode: quoteReq.shippingServiceCode,
    country: quoteReq.recipient.country,
    currency,
    items: quoteReq.items,
    itemsTotalMinor,
    shippingMinor,
    taxMinor,
    totalMinor
  })).slice(0, 16);

  return {
    contractVersion: CONTRACT_VERSION,
    mode,
    quoteId: `whcc-q-${quoteFingerprint}`,
    currency,
    itemsTotalMinor,
    shippingMinor,
    taxMinor,
    totalMinor,
    taxIncluded: true,
    isEstimate,
    expiresAt: new Date(nowMs + QUOTE_TTL_MS).toISOString(),
    warnings: warnings.slice(0, 20)
  };
}

function mapWhccShipmentStatus(rawStatus, deliveredAt) {
  if (deliveredAt) return 'delivered';
  const lower = String(rawStatus || '').toLowerCase();
  if (lower.includes('deliver')) return 'delivered';
  if (lower.includes('except') || lower.includes('fail') || lower.includes('return')) {
    return 'exception';
  }
  return 'in_transit';
}

function resolveLineItemIndex(item, fallbackIndex) {
  const metaIdx = item?.metadata?.orderItemIndex;
  if (typeof metaIdx === 'string' && /^\d+$/.test(metaIdx)) {
    const parsed = Number(metaIdx);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 999) {
      return parsed;
    }
  }
  return fallbackIndex;
}

function mapOrderStatusToV1(rawStatus, hasShipments) {
  const lower = String(rawStatus || '').toLowerCase();
  if (lower.includes('cancel')) return 'cancelled';
  if (lower.includes('fail') || lower.includes('reject')) return 'failed';
  if (lower.includes('ship') && hasShipments) return 'dispatched';
  if (lower.includes('prod') || lower.includes('print') || lower.includes('packag')) return 'in_production';
  if (lower.includes('stage') || lower.includes('submit') || lower.includes('pending')) return 'queued';
  return 'accepted';
}

/**
 * Maps a WHCC `2026-10` submission (which may fan out into 0..N WHCC orders)
 * plus optional full `FulfillmentOrder` details into normalized `externalOrders[]`,
 * `shipments[]`, and rolled-up submission status.
 */
function mapWhccSubmissionInternals(submission, orderDetailsById = new Map()) {
  const submissionIdRef = String(submission?.id || submission?.submissionId || '');
  const rawSubStatus = String(submission?.status || 'submitting');
  const subStatusLower = rawSubStatus.toLowerCase();
  const subItems = Array.isArray(submission?.items) ? submission.items : [];
  const subOrders = Array.isArray(submission?.orders) ? submission.orders : [];

  const allAllocations = subItems.map((item, idx) => ({
    orderItemIndex: resolveLineItemIndex(item, idx),
    quantity: Number.isSafeInteger(item?.quantity) && item.quantity >= 1 ? item.quantity : 1
  }));

  const externalOrders = [];
  const shipments = [];

  for (let i = 0; i < subOrders.length; i += 1) {
    const summaryOrder = subOrders[i];
    const orderId = String(summaryOrder?.id || summaryOrder?.orderNumber || '');
    if (!orderId) continue;
    const detail = orderDetailsById.get(orderId) || summaryOrder;
    const rawOrderStatus = String(detail?.status || summaryOrder?.status || rawSubStatus);
    const rawShipments = Array.isArray(detail?.shipments) ? detail.shipments : [];

    // Use order line items if present; fall back to submission items for single-order submissions.
    const lineAllocations = allAllocations.length > 0
      ? allAllocations.map((alloc) => ({
          orderItemIndex: alloc.orderItemIndex,
          quantity: alloc.quantity,
          status: (() => {
            const s = mapOrderStatusToV1(rawOrderStatus, rawShipments.length > 0);
            return s === 'queued' || s === 'accepted' ? 'allocated' : s;
          })(),
          rawStatus: rawOrderStatus.slice(0, 128)
        }))
      : [{
          orderItemIndex: 0,
          quantity: 1,
          status: (() => {
            const s = mapOrderStatusToV1(rawOrderStatus, rawShipments.length > 0);
            return s === 'queued' || s === 'accepted' ? 'allocated' : s;
          })(),
          rawStatus: rawOrderStatus.slice(0, 128)
        }];

    const mappedOrderStatus = mapOrderStatusToV1(rawOrderStatus, rawShipments.length > 0);
    externalOrders.push({
      externalOrderId: orderId,
      status: mappedOrderStatus,
      rawProviderStatus: rawOrderStatus.slice(0, 200),
      lineAllocations
    });

    for (let sIdx = 0; sIdx < rawShipments.length; sIdx += 1) {
      const sh = rawShipments[sIdx];
      const trackingUrl = sanitizeTrackingUrl(sh?.trackingUrl);
      const shippedAt = sh?.shippedAt ? normalizeIsoTimestamp(sh.shippedAt, undefined) : undefined;
      const deliveredAt = sh?.deliveredAt ? normalizeIsoTimestamp(sh.deliveredAt, undefined) : undefined;
      const shipment = {
        externalShipmentId: String(sh?.id || `${orderId}-ship-${sIdx + 1}`),
        externalOrderId: orderId,
        carrier: String(sh?.carrier || 'Unknown carrier').slice(0, 120),
        trackingNumber: String(sh?.trackingNumber || 'PENDING').slice(0, 200),
        status: mapWhccShipmentStatus(rawOrderStatus, deliveredAt),
        items: lineAllocations.map((l) => ({ orderItemIndex: l.orderItemIndex, quantity: l.quantity }))
      };
      if (trackingUrl) shipment.trackingUrl = trackingUrl;
      if (shippedAt) shipment.shippedAt = shippedAt;
      if (deliveredAt) shipment.deliveredAt = deliveredAt;
      shipments.push(shipment);
    }
  }

  let status;
  if (subStatusLower === 'canceled' || subStatusLower === 'cancelled') {
    status = 'cancelled';
  } else if (subStatusLower === 'failed') {
    status = 'failed';
  } else if (subStatusLower === 'staged' || subStatusLower === 'submitting') {
    status = 'queued';
  } else if (externalOrders.length > 0) {
    const dispatchedCount = externalOrders.filter((o) => o.status === 'dispatched').length;
    const cancelledCount = externalOrders.filter((o) => o.status === 'cancelled').length;
    const failedCount = externalOrders.filter((o) => o.status === 'failed').length;
    if (cancelledCount === externalOrders.length) status = 'cancelled';
    else if (dispatchedCount === externalOrders.length) status = 'dispatched';
    else if (dispatchedCount > 0) status = 'partially_dispatched';
    else if (failedCount === externalOrders.length) status = 'failed';
    else status = 'accepted';
  } else if (subStatusLower === 'shipped' && shipments.length > 0) {
    status = 'dispatched';
  } else if (subStatusLower === 'partially_failed') {
    status = 'partially_dispatched';
  } else {
    status = 'accepted';
  }

  return {
    submissionIdRef,
    rawSubStatus,
    status,
    externalOrders,
    shipments
  };
}

function mapWhccSubmissionToCreateResponse(submission, { mode, submissionId, apiKey = '' }) {
  const internals = mapWhccSubmissionInternals(submission);
  if (internals.status === 'failed' || internals.status === 'cancelled') {
    const rejectionCode = redactSecret(
      String(submission?.error?.code || 'SUBMISSION_REJECTED'),
      apiKey
    ).slice(0, 64) || 'SUBMISSION_REJECTED';
    const rejectionMessage = redactSecret(
      String(submission?.error?.message || `WHCC rejected submission (${internals.rawSubStatus})`),
      apiKey
    ).slice(0, 500) || 'WHCC rejected submission';
    return {
      contractVersion: CONTRACT_VERSION,
      mode,
      submissionId,
      status: 'rejected',
      externalOrders: [],
      rejectionCode,
      rejectionMessage
    };
  }

  // WHCC POST /v1/commerce/submissions is always asynchronous (202 Accepted).
  const response = {
    contractVersion: CONTRACT_VERSION,
    mode,
    submissionId,
    status: internals.status === 'accepted' ? 'accepted' : 'queued',
    externalOrders: internals.externalOrders
  };
  if (internals.submissionIdRef) {
    response.providerSubmissionRef = internals.submissionIdRef;
  }
  return response;
}

function mapWhccSubmissionToStatusResponse(submission, { mode, submissionId, orderDetailsById = new Map(), nowIso = new Date().toISOString(), apiKey = '' }) {
  const internals = mapWhccSubmissionInternals(submission, orderDetailsById);
  const response = {
    contractVersion: CONTRACT_VERSION,
    mode,
    submissionId,
    status: internals.status,
    externalOrders: internals.externalOrders,
    shipments: internals.shipments,
    rawProviderStatus: internals.rawSubStatus.slice(0, 200),
    updatedAt: normalizeIsoTimestamp(submission?.updatedAt || submission?.createdAt, nowIso)
  };
  if (internals.submissionIdRef) {
    response.providerSubmissionRef = internals.submissionIdRef;
  }
  if (internals.status === 'failed' && submission?.error?.message) {
    response.rejectionCode = redactSecret(String(submission.error.code || 'ORDER_FAILED'), apiKey).slice(0, 64) || 'ORDER_FAILED';
    response.rejectionMessage = redactSecret(String(submission.error.message), apiKey).slice(0, 500) || 'WHCC submission failed';
  }
  return response;
}

/**
 * Extracts and classifies WHCC RFC 9457 Problem Details (`application/problem+json`)
 * errors (`title`, `detail`, `invalidParams[]`), prioritizing auth codes and using
 * word-boundary regexes.
 */
function mapWhccError(statusCode, body, { fallbackCode = 'WHCC_ERROR', fallbackText = '', apiKey = '' } = {}) {
  let rawMessage = fallbackText || 'WHCC API rejected the request';
  if (body && typeof body === 'object') {
    const parts = [];
    if (typeof body.detail === 'string' && body.detail.trim()) parts.push(body.detail.trim());
    if (typeof body.message === 'string' && body.message.trim()) parts.push(body.message.trim());
    if (typeof body.title === 'string' && body.title.trim() && parts.length === 0) parts.push(body.title.trim());
    if (Array.isArray(body.invalidParams)) {
      for (const param of body.invalidParams) {
        if (param?.name || param?.reason) {
          parts.push(`${param.name || 'param'}: ${param.reason || 'invalid'}`);
        }
      }
    }
    if (Array.isArray(body.errors)) {
      for (const entry of body.errors) {
        parts.push(typeof entry === 'string' ? entry : (entry?.message || JSON.stringify(entry)));
      }
    }
    if (parts.length > 0) rawMessage = parts.join('; ');
  }

  const message = redactSecret(rawMessage, apiKey).slice(0, 480) || 'WHCC API rejected the request';
  const lower = message.toLowerCase();

  let code = fallbackCode;
  if (statusCode === 401 || statusCode === 403) {
    code = 'INVALID_API_KEY';
  } else if (/\bproductid\b/.test(lower) || /\bproduct\b/.test(lower) || /\bsku\b/.test(lower) || /\bselections\b/.test(lower)) {
    code = 'UNKNOWN_SKU';
  } else if (/\bcountry\b/.test(lower) || /\baddress\b/.test(lower) || /\bzip\b/.test(lower) || /\baddr1\b/.test(lower) || /\bstate\b/.test(lower)) {
    code = 'INVALID_ADDRESS';
  } else if (/\bpayment\b/.test(lower) || /\bfunds?\b/.test(lower) || /\bbalance\b/.test(lower) || /\bcredit\b/.test(lower) || /\bcard\b/.test(lower)) {
    code = 'PAYMENT_FAILED';
  } else if (/\bimage\b/.test(lower) || /\basset\b/.test(lower) || /\burl\b/.test(lower)) {
    code = 'ARTWORK_UNREACHABLE';
  }

  return { code, message };
}

module.exports = {
  QUOTE_TTL_MS,
  WHCC_MAX_IDEMPOTENCY_LEN,
  getCurrencyMinorDigits,
  majorToMinorUnits,
  normalizeWhccIdempotencyKey,
  normalizeIsoTimestamp,
  sanitizeTrackingUrl,
  parseWhccShipping,
  mapAddressToWhcc,
  mapItemsToConfiguredProducts,
  mapBasketPayloadToWhcc,
  mapWhccCalculateResponseToV1,
  mapWhccSubmissionInternals,
  mapWhccSubmissionToCreateResponse,
  mapWhccSubmissionToStatusResponse,
  mapWhccError
};
