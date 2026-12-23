'use strict';

const crypto = require('node:crypto');
const { ConnectorError } = require('../../contract/errors');
const { CONTRACT_VERSION } = require('../../contract/schema');
const { canonicalizeJson } = require('../../core/idempotencyCache');
const { redactSecret } = require('./client');

/**
 * WHCC v1 payload mapper.
 * ASSUMPTION: Field names (`orderItems`, `shipTo`, `confirmationId`, `subtotal`,
 * `shippingCost`, `tax`, `total`, `canCancel`, `packages`) are modeled on typical
 * WHCC Order Submit JSON payloads and must be verified against a live WHCC sandbox
 * account before production use.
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

function mapAddressToWhcc(recipient) {
  const addr = {
    Name: recipient.name,
    Addr1: recipient.line1,
    City: recipient.city,
    Zip: recipient.postalCode,
    Country: recipient.country
  };
  if (recipient.line2) addr.Addr2 = recipient.line2;
  if (recipient.region) addr.State = recipient.region;
  if (recipient.phone) addr.Phone = recipient.phone;
  if (recipient.email) addr.Email = recipient.email;
  return addr;
}

function mapOptionsToAttributes(externalOptions = {}) {
  const attributes = {};
  for (const key of Object.keys(externalOptions).sort()) {
    attributes[key] = externalOptions[key];
  }
  return attributes;
}

function mapQuoteRequestToWhcc(quoteReq) {
  const payload = {
    shippingMethod: quoteReq.shippingServiceCode,
    shipTo: mapAddressToWhcc(quoteReq.recipient),
    orderItems: quoteReq.items.map((item) => ({
      lineItemRef: String(item.orderItemIndex),
      productUID: item.externalProductCode,
      quantity: item.quantity,
      itemAttributes: mapOptionsToAttributes(item.externalOptions)
    }))
  };
  if (quoteReq.currencyHint) {
    payload.currency = quoteReq.currencyHint;
  }
  return payload;
}

function mapWhccQuoteResponseToV1(whccResp, quoteReq, { mode, nowMs = Date.now() }) {
  if (!whccResp || typeof whccResp !== 'object') {
    throw new ConnectorError('WHCC quote response was empty', 502, 'WHCC_INVALID_RESPONSE');
  }
  const currency = String(whccResp.currency || quoteReq.currencyHint || 'USD').toUpperCase();
  if (whccResp.subtotal === undefined && whccResp.itemsTotal === undefined) {
    throw new ConnectorError('WHCC quote response is missing subtotal', 502, 'WHCC_INVALID_RESPONSE');
  }

  const itemsTotalMinor = majorToMinorUnits(whccResp.subtotal ?? whccResp.itemsTotal, currency);
  const warnings = [];
  let isEstimate = false;

  let shippingMinor = 0;
  if (whccResp.shippingCost !== undefined && whccResp.shippingCost !== null) {
    shippingMinor = majorToMinorUnits(whccResp.shippingCost, currency);
  } else {
    isEstimate = true;
    warnings.push('Shipping cost was omitted by WHCC; quote total is an estimate.');
  }

  let taxMinor = 0;
  if (whccResp.tax !== undefined && whccResp.tax !== null) {
    taxMinor = majorToMinorUnits(whccResp.tax, currency);
  } else {
    isEstimate = true;
    warnings.push('Tax amount was omitted by WHCC; quote total is an estimate excluding tax.');
  }

  const totalMinor = whccResp.total !== undefined && whccResp.total !== null
    ? majorToMinorUnits(whccResp.total, currency)
    : itemsTotalMinor + shippingMinor + taxMinor;

  if (quoteReq.currencyHint && currency !== quoteReq.currencyHint) {
    warnings.push(`WHCC quoted in ${currency} instead of requested ${quoteReq.currencyHint}.`);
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
    taxIncluded: Boolean(whccResp.taxIncluded),
    isEstimate,
    expiresAt: new Date(nowMs + QUOTE_TTL_MS).toISOString(),
    warnings: warnings.slice(0, 20)
  };
}

function mapSubmissionRequestToWhcc(submissionReq, { idempotencyKey, resolvedArtwork = null } = {}) {
  const artworkByIndex = new Map();
  if (Array.isArray(resolvedArtwork)) {
    for (const entry of resolvedArtwork) {
      if (entry && Number.isSafeInteger(entry.orderItemIndex) && typeof entry.url === 'string') {
        artworkByIndex.set(entry.orderItemIndex, entry.url);
      }
    }
  }

  const payload = {
    merchantReference: submissionReq.submissionId,
    shippingMethod: submissionReq.shippingServiceCode,
    shipTo: mapAddressToWhcc(submissionReq.recipient),
    orderItems: submissionReq.items.map((item) => {
      const assetUrl = artworkByIndex.get(item.orderItemIndex) || item.artwork.url;
      return {
        lineItemRef: String(item.orderItemIndex),
        productUID: item.externalProductCode,
        quantity: item.quantity,
        itemAttributes: mapOptionsToAttributes(item.externalOptions),
        itemAssets: [
          {
            filePath: assetUrl,
            sha256: item.artwork.sha256,
            mimeType: item.artwork.mimeType
          }
        ]
      };
    })
  };

  if (idempotencyKey) {
    payload.idempotencyKey = normalizeWhccIdempotencyKey(idempotencyKey);
  }
  return payload;
}

function resolveLineItemIndex(item, fallbackIndex) {
  const ref = item?.lineItemRef;
  if (typeof ref === 'string' && /^\d+$/.test(ref)) {
    const parsed = Number(ref);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 999) {
      return parsed;
    }
  }
  return fallbackIndex;
}

function mapPackageStatus(rawStatus, deliveredAt, shippedAt) {
  if (deliveredAt) return 'delivered';
  const normalized = String(rawStatus || '').toLowerCase();
  if (normalized.includes('deliver')) return 'delivered';
  if (normalized.includes('except') || normalized.includes('fail') || normalized.includes('return')) {
    return 'exception';
  }
  if (normalized.includes('transit') || normalized.includes('ship') || normalized.includes('dispatch') || shippedAt) {
    return 'in_transit';
  }
  return 'created';
}

function mapWhccOrderInternals(whccOrder) {
  const orderId = String(whccOrder?.orderId || whccOrder?.confirmationId || '');
  const rawStatus = String(whccOrder?.status || 'Received');
  const statusLower = rawStatus.toLowerCase();
  const rawItems = Array.isArray(whccOrder?.orderItems) ? whccOrder.orderItems : [];
  const rawPackages = Array.isArray(whccOrder?.packages) ? whccOrder.packages : [];

  const itemIndexById = new Map();
  const itemIndexByRef = new Map();
  const shippedQtyByIndex = new Map();

  rawItems.forEach((item, idx) => {
    const orderItemIndex = resolveLineItemIndex(item, idx);
    if (item?.id !== undefined && item?.id !== null && String(item.id) !== '') {
      itemIndexById.set(String(item.id), orderItemIndex);
    }
    if (item?.lineItemRef !== undefined && item?.lineItemRef !== null && String(item.lineItemRef) !== '') {
      itemIndexByRef.set(String(item.lineItemRef), orderItemIndex);
    }
  });

  const shipments = [];
  for (const pkg of rawPackages) {
    const pkgItems = Array.isArray(pkg?.items) ? pkg.items : [];
    const mappedItems = [];
    for (const pItem of pkgItems) {
      let idx;
      if (pItem?.itemId !== undefined && pItem?.itemId !== null) {
        idx = itemIndexById.get(String(pItem.itemId));
      } else if (pItem?.lineItemRef !== undefined && pItem?.lineItemRef !== null) {
        idx = itemIndexByRef.get(String(pItem.lineItemRef));
      }
      if (idx === undefined) continue;
      const qty = Number.isSafeInteger(pItem?.quantity) && pItem.quantity >= 1 ? pItem.quantity : 1;
      mappedItems.push({ orderItemIndex: idx, quantity: qty });
      shippedQtyByIndex.set(idx, (shippedQtyByIndex.get(idx) || 0) + qty);
    }
    if (mappedItems.length === 0) continue;

    const shippedAt = pkg?.shippedAt ? normalizeIsoTimestamp(pkg.shippedAt, undefined) : undefined;
    const deliveredAt = pkg?.deliveredAt ? normalizeIsoTimestamp(pkg.deliveredAt, undefined) : undefined;
    const trackingUrl = sanitizeTrackingUrl(pkg?.trackingUrl);

    const shipment = {
      externalShipmentId: String(pkg?.packageId || `pkg-${shipments.length + 1}`),
      carrier: String(pkg?.carrier || 'Unknown carrier').slice(0, 120),
      trackingNumber: String(pkg?.trackingNumber || 'PENDING').slice(0, 200),
      status: mapPackageStatus(pkg?.status, deliveredAt, shippedAt),
      items: mappedItems
    };
    if (orderId) shipment.externalOrderId = orderId;
    if (trackingUrl) shipment.trackingUrl = trackingUrl;
    if (shippedAt) shipment.shippedAt = shippedAt;
    if (deliveredAt) shipment.deliveredAt = deliveredAt;
    shipments.push(shipment);
  }

  const isCancelled = statusLower === 'cancelled' || statusLower === 'canceled';
  const isRejected = statusLower === 'rejected';
  const isQueued = statusLower === 'queued' || statusLower === 'received' || statusLower === 'awaiting_assets';

  const lineAllocations = rawItems.map((item, idx) => {
    const orderItemIndex = resolveLineItemIndex(item, idx);
    const quantity = Number.isSafeInteger(item?.quantity) && item.quantity >= 1 ? item.quantity : 1;
    const itemStatusLower = String(item?.status || '').toLowerCase();
    const shippedQty = shippedQtyByIndex.get(orderItemIndex) || 0;

    let status;
    if (isCancelled) {
      status = 'cancelled';
    } else if (itemStatusLower === 'error' || itemStatusLower === 'failed' || itemStatusLower === 'cancelled') {
      status = 'failed';
    } else if (shippedQty >= quantity) {
      status = 'dispatched';
    } else if (statusLower === 'inproduction' || statusLower === 'in_production' || itemStatusLower === 'in_production') {
      status = 'in_production';
    } else {
      status = 'allocated';
    }

    return {
      orderItemIndex,
      quantity,
      status,
      rawStatus: String(item?.status || rawStatus).slice(0, 128)
    };
  });

  const externalOrderStatus = computeRolledUpOrderStatus({
    isCancelled,
    isQueued,
    lineAllocations
  });

  const externalOrders = orderId && lineAllocations.length > 0
    ? [
        {
          externalOrderId: orderId,
          status: externalOrderStatus,
          rawProviderStatus: rawStatus.slice(0, 200),
          lineAllocations
        }
      ]
    : [];

  return {
    orderId,
    rawStatus,
    isCancelled,
    isRejected,
    isQueued,
    externalOrderStatus,
    externalOrders,
    shipments
  };
}

function computeRolledUpOrderStatus({ isCancelled, isQueued, lineAllocations }) {
  if (isCancelled) return 'cancelled';
  if (lineAllocations.length === 0) {
    return isQueued ? 'queued' : 'accepted';
  }
  const statuses = lineAllocations.map((line) => line.status);
  const dispatchedCount = statuses.filter((s) => s === 'dispatched').length;
  const failedCount = statuses.filter((s) => s === 'failed').length;
  const cancelledCount = statuses.filter((s) => s === 'cancelled').length;

  if (cancelledCount === statuses.length) return 'cancelled';
  if (dispatchedCount === statuses.length) return 'dispatched';
  if (dispatchedCount > 0) return 'partially_dispatched';
  if (failedCount === statuses.length) return 'failed';
  if (statuses.some((s) => s === 'in_production')) return 'in_production';
  if (isQueued) return 'queued';
  return 'accepted';
}

function mapWhccOrderToSubmissionResponse(whccOrder, { mode, submissionId, apiKey = '' }) {
  const mapped = mapWhccOrderInternals(whccOrder);
  if (mapped.isRejected || mapped.isCancelled) {
    const rejectionCode = redactSecret(
      String(whccOrder?.errorCode || 'SUBMISSION_REJECTED'),
      apiKey
    ).slice(0, 64) || 'SUBMISSION_REJECTED';
    const rejectionMessage = redactSecret(
      String(whccOrder?.errorMessage || `WHCC rejected submission (${mapped.rawStatus})`),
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

  const response = {
    contractVersion: CONTRACT_VERSION,
    mode,
    submissionId,
    status: mapped.isQueued ? 'queued' : 'accepted',
    externalOrders: mapped.externalOrders
  };
  if (mapped.orderId) {
    response.providerSubmissionRef = mapped.orderId;
  }
  return response;
}

function mapWhccOrderToSubmissionStatusResponse(whccOrder, { mode, submissionId, nowIso = new Date().toISOString(), apiKey = '' }) {
  const mapped = mapWhccOrderInternals(whccOrder);
  let status;
  switch (mapped.externalOrderStatus) {
    case 'in_production':
      status = 'accepted';
      break;
    case 'queued':
    case 'accepted':
    case 'partially_dispatched':
    case 'dispatched':
    case 'cancelled':
    case 'failed':
      status = mapped.externalOrderStatus;
      break;
    default:
      status = 'accepted';
  }

  const response = {
    contractVersion: CONTRACT_VERSION,
    mode,
    submissionId,
    status,
    externalOrders: mapped.externalOrders,
    shipments: mapped.shipments,
    rawProviderStatus: mapped.rawStatus.slice(0, 200),
    updatedAt: normalizeIsoTimestamp(whccOrder?.updatedAt || whccOrder?.createdAt, nowIso)
  };
  if (mapped.orderId) {
    response.providerSubmissionRef = mapped.orderId;
  }
  if (status === 'failed' && whccOrder?.errorMessage) {
    response.rejectionCode = redactSecret(String(whccOrder.errorCode || 'ORDER_FAILED'), apiKey).slice(0, 64) || 'ORDER_FAILED';
    response.rejectionMessage = redactSecret(String(whccOrder.errorMessage), apiKey).slice(0, 500) || 'WHCC order failed';
  }
  return response;
}

function mapWhccError(statusCode, body, { fallbackCode = 'WHCC_ERROR', fallbackText = '', apiKey = '' } = {}) {
  let rawMessage = fallbackText || 'WHCC API rejected the request';
  if (body && typeof body === 'object') {
    const parts = [];
    if (typeof body.message === 'string' && body.message.trim()) parts.push(body.message.trim());
    if (typeof body.error === 'string' && body.error.trim()) parts.push(body.error.trim());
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
  } else if (/\bproductuid\b/.test(lower) || /\bproduct\b/.test(lower) || /\bsku\b/.test(lower)) {
    code = 'UNKNOWN_SKU';
  } else if (/\bcountry\b/.test(lower) || /\baddress\b/.test(lower) || /\bzip\b/.test(lower) || /\bshipto\b/.test(lower)) {
    code = 'INVALID_ADDRESS';
  } else if (/\bpayment\b/.test(lower) || /\bfunds?\b/.test(lower) || /\bbalance\b/.test(lower) || /\bcredit\b/.test(lower) || /\bcard\b/.test(lower)) {
    code = 'PAYMENT_FAILED';
  } else if (/\basset\b/.test(lower) || /\burl\b/.test(lower) || /\bimage\b/.test(lower)) {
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
  mapQuoteRequestToWhcc,
  mapWhccQuoteResponseToV1,
  mapSubmissionRequestToWhcc,
  mapWhccOrderInternals,
  mapWhccOrderToSubmissionResponse,
  mapWhccOrderToSubmissionStatusResponse,
  mapWhccError
};
