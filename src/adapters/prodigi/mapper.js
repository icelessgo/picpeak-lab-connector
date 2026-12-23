'use strict';

const crypto = require('node:crypto');
const { ConnectorError } = require('../../contract/errors');
const { CONTRACT_VERSION } = require('../../contract/schema');
const { canonicalizeJson } = require('../../core/idempotencyCache');
const { redactSecret } = require('./client');

/**
 * Prodigi API v5 <-> `print-lab-connector/v1` mapper.
 * Verified live against `https://api.prodigi.com/v5` (`/quotes/order`, `/orders`,
 * `/orders/{id}`, `/orders/{id}:cancel`).
 */

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW',
  'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'
]);
const THREE_DECIMAL_CURRENCIES = new Set([
  'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'
]);

const QUOTE_TTL_MS = 15 * 60 * 1000;
const PRODIGI_MAX_IDEMPOTENCY_LEN = 100;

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
function majorToMinorUnits(amount, currency = 'EUR') {
  const raw = typeof amount === 'number' && Number.isFinite(amount)
    ? String(amount)
    : typeof amount === 'string'
      ? amount.trim()
      : '';
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new ConnectorError(
      `Invalid monetary amount from Prodigi: "${String(amount)}"`,
      502,
      'PRODIGI_INVALID_RESPONSE'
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
    throw new ConnectorError('Monetary amount exceeds safe integer range', 502, 'PRODIGI_INVALID_RESPONSE');
  }
  return Number(minorBigInt);
}

/**
 * Fits PicPeak's 16..128-char Idempotency-Key within Prodigi's 100-char limit.
 * Also hashes keys beginning with `pp-` so literal keys can never collide with hashed ones.
 */
function normalizeProdigiIdempotencyKey(idempotencyKey) {
  if (idempotencyKey.length <= PRODIGI_MAX_IDEMPOTENCY_LEN && !idempotencyKey.startsWith('pp-')) {
    return idempotencyKey;
  }
  return `pp-${sha256Hex(idempotencyKey).slice(0, 64)}`;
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

function extractItemOptions(externalOptions = {}) {
  const printArea = typeof externalOptions.printArea === 'string' && externalOptions.printArea.trim()
    ? externalOptions.printArea.trim()
    : 'default';
  const sizing = typeof externalOptions.sizing === 'string' && externalOptions.sizing.trim()
    ? externalOptions.sizing.trim()
    : 'fillPrintArea';
  const attributes = {};
  for (const key of Object.keys(externalOptions).sort()) {
    if (key === 'printArea' || key === 'sizing') continue;
    attributes[key] = String(externalOptions[key]);
  }
  return { printArea, sizing, attributes };
}

/**
 * Maps `QuoteRequest` into Prodigi v5 `POST /v5/quotes/order`.
 */
function mapQuoteRequestToProdigi(quoteReq) {
  const payload = {
    shippingMethod: quoteReq.shippingServiceCode,
    shippingAddress: {
      countryCode: quoteReq.recipient.country
    },
    items: quoteReq.items.map((item) => {
      const { attributes } = extractItemOptions(item.externalOptions);
      const entry = {
        catalogueVariantId: item.externalProductCode,
        quantity: item.quantity
      };
      if (Object.keys(attributes).length > 0) {
        entry.attributes = attributes;
      }
      return entry;
    })
  };
  if (quoteReq.currencyHint) {
    payload.currency = quoteReq.currencyHint;
  }
  return payload;
}

/**
 * Maps Prodigi v5 `POST /v5/quotes/order` (`{ data: { items, shipping, tax, total, shippingOptions } }`)
 * into `print-lab-connector/v1` `QuoteResponse`.
 */
function mapProdigiQuoteResponseToV1(prodigiResp, quoteReq, { mode, nowMs = Date.now() }) {
  const data = prodigiResp?.data || prodigiResp;
  if (!data || typeof data !== 'object') {
    throw new ConnectorError('Prodigi v5 quote response is missing data', 502, 'PRODIGI_INVALID_RESPONSE');
  }

  const options = Array.isArray(data.shippingOptions) ? data.shippingOptions : [];
  const desiredMethod = String(quoteReq.shippingServiceCode || '').toLowerCase();
  const matchedOption = options.find(
    (opt) => typeof opt?.method === 'string' && opt.method.toLowerCase() === desiredMethod
  );

  const selected = matchedOption || (data.items ? data : options[0]);
  if (!selected || !selected.items) {
    throw new ConnectorError('Prodigi v5 quote response is missing items pricing', 502, 'PRODIGI_INVALID_RESPONSE');
  }

  const warnings = [];
  if (options.length > 0 && !matchedOption && !data.items) {
    warnings.push(
      `Prodigi did not return shipping method "${quoteReq.shippingServiceCode}"; fell back to "${selected.method}".`
    );
  }

  const currency = String(
    selected.total?.currency ||
    selected.items?.currency ||
    selected.shipping?.currency ||
    quoteReq.currencyHint ||
    'EUR'
  ).toUpperCase();

  const itemsTotalMinor = majorToMinorUnits(selected.items.amount, currency);
  const shippingCost = selected.shipping || selected.cost;
  let isEstimate = false;
  let shippingMinor = 0;

  if (shippingCost && shippingCost.amount !== undefined && shippingCost.amount !== null) {
    shippingMinor = majorToMinorUnits(shippingCost.amount, currency);
  } else {
    isEstimate = true;
    warnings.push('Shipping amount was omitted by Prodigi.');
  }

  let taxMinor = 0;
  if (selected.tax && selected.tax.amount !== undefined && selected.tax.amount !== null) {
    taxMinor = majorToMinorUnits(selected.tax.amount, currency);
  } else {
    isEstimate = true;
    warnings.push('Tax amount was omitted by Prodigi; quote total is an estimate excluding tax.');
  }

  const totalMinor = selected.total && selected.total.amount !== undefined && selected.total.amount !== null
    ? majorToMinorUnits(selected.total.amount, currency)
    : itemsTotalMinor + shippingMinor + taxMinor;

  if (quoteReq.currencyHint && currency !== quoteReq.currencyHint) {
    warnings.push(`Prodigi quoted in ${currency} instead of requested ${quoteReq.currencyHint}.`);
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
    quoteId: `prodigi-q-${quoteFingerprint}`,
    currency,
    itemsTotalMinor,
    shippingMinor,
    taxMinor,
    totalMinor,
    taxIncluded: false,
    isEstimate,
    expiresAt: new Date(nowMs + QUOTE_TTL_MS).toISOString(),
    warnings: warnings.slice(0, 20)
  };
}

function mapRecipientToProdigi(recipient) {
  const address = {
    line1: recipient.line1,
    townOrCity: recipient.city,
    postalOrZipCode: recipient.postalCode,
    countryCode: recipient.country
  };
  if (recipient.line2) address.line2 = recipient.line2;
  if (recipient.region) address.stateOrCounty = recipient.region;

  const out = {
    name: recipient.name,
    address
  };
  if (recipient.email) out.email = recipient.email;
  if (recipient.phone) out.phoneNumber = recipient.phone;
  return out;
}

/**
 * Maps `SubmissionRequest` into Prodigi v5 `POST /v5/orders` with `submit: true`.
 */
function mapSubmissionRequestToProdigi(submissionReq, { resolvedArtwork = null } = {}) {
  const artworkByIndex = new Map();
  if (Array.isArray(resolvedArtwork)) {
    for (const entry of resolvedArtwork) {
      if (entry && Number.isSafeInteger(entry.orderItemIndex) && typeof entry.url === 'string') {
        artworkByIndex.set(entry.orderItemIndex, entry.url);
      }
    }
  }

  return {
    merchantReference: submissionReq.submissionId,
    shippingMethod: submissionReq.shippingServiceCode,
    submit: true,
    recipient: mapRecipientToProdigi(submissionReq.recipient),
    items: submissionReq.items.map((item) => {
      const { printArea, sizing, attributes } = extractItemOptions(item.externalOptions);
      const assetUrl = artworkByIndex.get(item.orderItemIndex) || item.artwork.url;
      const entry = {
        merchantReference: String(item.orderItemIndex),
        catalogueVariantId: item.externalProductCode,
        quantity: item.quantity,
        sizing,
        assets: [{ printArea, url: assetUrl }]
      };
      if (Object.keys(attributes).length > 0) {
        entry.attributes = attributes;
      }
      return entry;
    })
  };
}

function resolveOrderItemIndex(prodigiItem, fallbackIndex) {
  const ref = prodigiItem?.merchantReference;
  if (typeof ref === 'string' && /^\d+$/.test(ref)) {
    const parsed = Number(ref);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 999) {
      return parsed;
    }
  }
  return fallbackIndex;
}

function mapShipmentStatus(rawStatus, deliveredAt, shippedAt) {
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

function mapProdigiOrderInternals(prodigiOrder) {
  const orderId = String(prodigiOrder?.id || '');
  const rawStatus = String(prodigiOrder?.status || 'pending_submission');
  const statusLower = rawStatus.toLowerCase();
  const issues = Array.isArray(prodigiOrder?.issues) ? prodigiOrder.issues : [];
  const rawItems = Array.isArray(prodigiOrder?.items) ? prodigiOrder.items : [];
  const rawShipments = Array.isArray(prodigiOrder?.shipments) ? prodigiOrder.shipments : [];

  const itemIndexById = new Map();
  const shippedQtyByIndex = new Map();
  const failedItemIds = new Set();

  for (const issue of issues) {
    const sev = String(issue?.severity || '').toLowerCase();
    const msg = String(issue?.message || '').toLowerCase();
    if (sev === 'error' || msg.includes('error') || msg.includes('cancel')) {
      const idMatch = /\bitem\s+(\d+)\b/i.exec(issue?.message || '');
      if (idMatch) failedItemIds.add(idMatch[1]);
      if (issue?.itemId) failedItemIds.add(String(issue.itemId));
    }
  }

  rawItems.forEach((item, idx) => {
    const orderItemIndex = resolveOrderItemIndex(item, idx);
    if (item?.id) itemIndexById.set(String(item.id), orderItemIndex);
  });

  const shipments = [];
  for (const rawShipment of rawShipments) {
    const rawShipmentItems = Array.isArray(rawShipment?.items) ? rawShipment.items : [];
    const mappedItems = [];
    for (const sItem of rawShipmentItems) {
      const key = String(sItem?.itemId ?? sItem?.id ?? '');
      const idx = itemIndexById.get(key);
      if (idx === undefined) continue;
      const qty = Number.isSafeInteger(sItem?.quantity) && sItem.quantity >= 1 ? sItem.quantity : 1;
      mappedItems.push({ orderItemIndex: idx, quantity: qty });
      shippedQtyByIndex.set(idx, (shippedQtyByIndex.get(idx) || 0) + qty);
    }
    if (mappedItems.length === 0) continue;

    const shippedAt = rawShipment?.dispatchDate || rawShipment?.shippedAt
      ? normalizeIsoTimestamp(rawShipment.dispatchDate || rawShipment.shippedAt, undefined)
      : undefined;
    const deliveredAt = rawShipment?.deliveredDate || rawShipment?.deliveredAt
      ? normalizeIsoTimestamp(rawShipment.deliveredDate || rawShipment.deliveredAt, undefined)
      : undefined;
    const trackingUrl = sanitizeTrackingUrl(rawShipment?.tracking?.url || rawShipment?.trackingUrl);

    const shipment = {
      externalShipmentId: String(rawShipment?.id || `ship-${shipments.length + 1}`),
      carrier: String(rawShipment?.carrier?.name || rawShipment?.carrier || 'Unknown carrier').slice(0, 120),
      trackingNumber: String(rawShipment?.tracking?.number || rawShipment?.trackingNumber || 'PENDING').slice(0, 200),
      status: mapShipmentStatus(rawShipment?.status, deliveredAt, shippedAt),
      items: mappedItems
    };
    if (orderId) shipment.externalOrderId = orderId;
    if (trackingUrl) shipment.trackingUrl = trackingUrl;
    if (shippedAt) shipment.shippedAt = shippedAt;
    if (deliveredAt) shipment.deliveredAt = deliveredAt;
    shipments.push(shipment);
  }

  const isCancelled = statusLower === 'cancelled' || statusLower === 'canceled';
  const isQueued =
    statusLower === 'draft' ||
    statusLower === 'pending_submission' ||
    statusLower === 'on_hold' ||
    statusLower === 'awaiting_assets';

  const lineAllocations = rawItems.map((item, idx) => {
    const orderItemIndex = resolveOrderItemIndex(item, idx);
    const quantity = Number.isSafeInteger(item?.quantity) && item.quantity >= 1 ? item.quantity : 1;
    const itemStatusLower = String(item?.status || '').toLowerCase();
    const shippedQty = shippedQtyByIndex.get(orderItemIndex) || 0;
    const hasFailure =
      failedItemIds.has(String(item?.id || '')) ||
      itemStatusLower === 'error' ||
      itemStatusLower === 'failed' ||
      itemStatusLower === 'cancelled';

    let status;
    if (isCancelled) {
      status = 'cancelled';
    } else if (hasFailure) {
      status = 'failed';
    } else if (shippedQty >= quantity) {
      status = 'dispatched';
    } else if (statusLower === 'in_progress' || statusLower === 'in_production' || itemStatusLower === 'in_production') {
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
    lineAllocations,
    statusLower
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
    isQueued,
    externalOrderStatus,
    externalOrders,
    shipments,
    issues
  };
}

function computeRolledUpOrderStatus({ isCancelled, isQueued, lineAllocations, statusLower }) {
  if (isCancelled) return 'cancelled';
  if (lineAllocations.length === 0) {
    if (statusLower === 'failed' || statusLower === 'error') return 'failed';
    if (isQueued) return 'queued';
    return 'accepted';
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

function mapProdigiOrderToSubmissionResponse(prodigiOrder, { mode, submissionId, apiKey = '' }) {
  const mapped = mapProdigiOrderInternals(prodigiOrder);

  if (mapped.isCancelled || mapped.rawStatus.toLowerCase() === 'failed') {
    const firstIssue = mapped.issues[0];
    const rejectionCode = redactSecret(
      String(firstIssue?.code || 'SUBMISSION_REJECTED'),
      apiKey
    ).slice(0, 64) || 'SUBMISSION_REJECTED';
    const rejectionMessage = redactSecret(
      String(firstIssue?.message || `Prodigi rejected submission (${mapped.rawStatus})`),
      apiKey
    ).slice(0, 500) || 'Prodigi rejected submission';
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

function mapProdigiOrderToSubmissionStatusResponse(prodigiOrder, { mode, submissionId, nowIso = new Date().toISOString(), apiKey = '' }) {
  const mapped = mapProdigiOrderInternals(prodigiOrder);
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
    updatedAt: normalizeIsoTimestamp(prodigiOrder?.updatedAt || prodigiOrder?.createdAt, nowIso)
  };
  if (mapped.orderId) {
    response.providerSubmissionRef = mapped.orderId;
  }
  if (status === 'failed' && mapped.issues.length > 0) {
    const firstIssue = mapped.issues[0];
    if (firstIssue?.code) {
      response.rejectionCode = redactSecret(String(firstIssue.code), apiKey).slice(0, 64) || 'ORDER_FAILED';
    }
    if (firstIssue?.message) {
      response.rejectionMessage = redactSecret(String(firstIssue.message), apiKey).slice(0, 500) || 'Prodigi order failed';
    }
  }
  return response;
}

function extractProdigiErrorSummary(body, fallbackText = '') {
  if (!body || typeof body !== 'object') {
    return fallbackText || 'Prodigi API rejected the request';
  }
  const parts = [];
  if (typeof body.message === 'string' && body.message.trim()) {
    parts.push(body.message.trim());
  }
  if (Array.isArray(body.issues)) {
    for (const issue of body.issues) {
      const label = issue?.field ? `${issue.field}: ` : '';
      const msg = issue?.message || issue?.code || JSON.stringify(issue);
      parts.push(`${label}${msg}`);
    }
  }
  const combined = parts.join('; ').trim();
  return combined || fallbackText || 'Prodigi API rejected the request';
}

function mapProdigiError(statusCode, body, { fallbackCode = 'PRODIGI_ERROR', fallbackText = '', apiKey = '' } = {}) {
  const rawMessage = redactSecret(extractProdigiErrorSummary(body, fallbackText), apiKey);
  const message = rawMessage.slice(0, 480) || 'Prodigi API rejected the request';
  const lower = message.toLowerCase();

  let code = fallbackCode;
  if (statusCode === 401 || statusCode === 403) {
    code = 'INVALID_API_KEY';
  } else if (/\bcataloguevariantid\b/.test(lower) || /\bsku\b/.test(lower) || /\bproduct\b/.test(lower)) {
    code = 'UNKNOWN_SKU';
  } else if (/\bcountry\b/.test(lower) || /\bcountrycode\b/.test(lower) || /\baddress\b/.test(lower) || /\brecipient\b/.test(lower) || /\bpostal\b/.test(lower)) {
    code = 'INVALID_ADDRESS';
  } else if (/\bpayment\b/.test(lower) || /\bfunds?\b/.test(lower) || /\bbalance\b/.test(lower) || /\bcredit\b/.test(lower)) {
    code = 'PAYMENT_FAILED';
  } else if (/\basset\b/.test(lower) || /\burl\b/.test(lower)) {
    code = 'ARTWORK_UNREACHABLE';
  }

  return { code, message };
}

module.exports = {
  QUOTE_TTL_MS,
  PRODIGI_MAX_IDEMPOTENCY_LEN,
  getCurrencyMinorDigits,
  majorToMinorUnits,
  normalizeProdigiIdempotencyKey,
  normalizeIsoTimestamp,
  sanitizeTrackingUrl,
  mapQuoteRequestToProdigi,
  mapProdigiQuoteResponseToV1,
  mapSubmissionRequestToProdigi,
  mapProdigiOrderInternals,
  mapProdigiOrderToSubmissionResponse,
  mapProdigiOrderToSubmissionStatusResponse,
  mapProdigiError
};
