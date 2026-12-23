'use strict';

const crypto = require('node:crypto');
const { ConnectorError } = require('../../contract/errors');
const { CONTRACT_VERSION } = require('../../contract/schema');
const { canonicalizeJson } = require('../../core/idempotencyCache');
const { redactSecret } = require('./client');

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
 * Converts a Prodigi major-unit decimal string (e.g. "12.34") into an exact
 * integer minor-unit amount (e.g. 1234) using BigInt arithmetic to avoid
 * IEEE-754 floating-point drift. Rounds half-up if extra fractional digits exist.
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
  const intValue = BigInt(intPart) * scale;

  let minorBigInt = intValue;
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

function mapQuoteRequestToProdigi(quoteReq) {
  const payload = {
    shippingMethod: quoteReq.shippingServiceCode,
    destinationCountryCode: quoteReq.recipient.country,
    items: quoteReq.items.map((item) => {
      const { printArea, attributes } = extractItemOptions(item.externalOptions);
      const entry = {
        sku: item.externalProductCode,
        copies: item.quantity,
        assets: [{ printArea }]
      };
      if (Object.keys(attributes).length > 0) {
        entry.attributes = attributes;
      }
      return entry;
    })
  };
  if (quoteReq.currencyHint) {
    payload.currencyCode = quoteReq.currencyHint;
  }
  return payload;
}

function mapProdigiQuoteResponseToV1(prodigiResp, quoteReq, { mode, nowMs = Date.now() }) {
  const quotes = Array.isArray(prodigiResp?.quotes) ? prodigiResp.quotes : [];
  if (quotes.length === 0) {
    throw new ConnectorError(
      'Prodigi returned no quotes for the requested items and shipping method',
      422,
      'QUOTE_REJECTED'
    );
  }
  const desiredMethod = String(quoteReq.shippingServiceCode || '').toLowerCase();
  const matched = quotes.find(
    (q) => typeof q?.shipmentMethod === 'string' && q.shipmentMethod.toLowerCase() === desiredMethod
  );
  const selected = matched || quotes[0];

  const costSummary = selected?.costSummary;
  if (!costSummary || !costSummary.items) {
    throw new ConnectorError(
      'Prodigi quote response is missing costSummary',
      502,
      'PRODIGI_INVALID_RESPONSE'
    );
  }

  const currency = String(
    costSummary.totalCost?.currency ||
    costSummary.items?.currency ||
    costSummary.shipping?.currency ||
    quoteReq.currencyHint ||
    'EUR'
  ).toUpperCase();

  const itemsTotalMinor = majorToMinorUnits(costSummary.items.amount, currency);
  const shippingMinor = costSummary.shipping
    ? majorToMinorUnits(costSummary.shipping.amount, currency)
    : 0;

  const warnings = [];
  if (!matched && selected?.shipmentMethod) {
    warnings.push(
      `Prodigi did not return shipping method "${quoteReq.shippingServiceCode}"; fell back to "${selected.shipmentMethod}".`
    );
  }
  let isEstimate = false;
  let taxMinor = 0;

  if (costSummary.totalTax && costSummary.totalTax.amount !== undefined && costSummary.totalTax.amount !== null) {
    taxMinor = majorToMinorUnits(costSummary.totalTax.amount, currency);
  } else {
    isEstimate = true;
    warnings.push('Tax amount was omitted by Prodigi; quote total is an estimate excluding tax.');
  }

  if (!costSummary.shipping || costSummary.shipping.amount === undefined) {
    isEstimate = true;
    warnings.push('Shipping amount was omitted by Prodigi.');
  }

  const totalMinor = costSummary.totalCost && costSummary.totalCost.amount !== undefined
    ? majorToMinorUnits(costSummary.totalCost.amount, currency)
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
    taxIncluded: Boolean(selected.taxIncluded),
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

function mapSubmissionRequestToProdigi(submissionReq, { idempotencyKey, resolvedArtwork = null } = {}) {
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
    recipient: mapRecipientToProdigi(submissionReq.recipient),
    items: submissionReq.items.map((item) => {
      const { printArea, sizing, attributes } = extractItemOptions(item.externalOptions);
      const assetUrl = artworkByIndex.get(item.orderItemIndex) || item.artwork.url;
      const entry = {
        merchantReference: String(item.orderItemIndex),
        sku: item.externalProductCode,
        copies: item.quantity,
        sizing,
        assets: [{ printArea, url: assetUrl }]
      };
      if (Object.keys(attributes).length > 0) {
        entry.attributes = attributes;
      }
      return entry;
    })
  };

  if (idempotencyKey) {
    payload.idempotencyKey = normalizeProdigiIdempotencyKey(idempotencyKey);
  }
  return payload;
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

function mapShipmentStatus(rawStatus, deliveredDate, dispatchDate) {
  if (deliveredDate) return 'delivered';
  const normalized = String(rawStatus || '').toLowerCase();
  if (normalized.includes('deliver')) return 'delivered';
  if (normalized.includes('except') || normalized.includes('fail') || normalized.includes('return')) {
    return 'exception';
  }
  if (normalized.includes('transit') || normalized.includes('ship') || normalized.includes('dispatch') || dispatchDate) {
    return 'in_transit';
  }
  return 'created';
}

function mapProdigiOrderInternals(prodigiOrder) {
  const orderId = String(prodigiOrder?.id || '');
  const stage = String(prodigiOrder?.status?.stage || 'InProgress');
  const stageLower = stage.toLowerCase();
  const details = prodigiOrder?.status?.details || {};
  const issues = Array.isArray(prodigiOrder?.status?.issues) ? prodigiOrder.status.issues : [];
  const rawItems = Array.isArray(prodigiOrder?.items) ? prodigiOrder.items : [];
  const rawShipments = Array.isArray(prodigiOrder?.shipments) ? prodigiOrder.shipments : [];

  const itemIndexById = new Map();
  const shippedQtyByIndex = new Map();
  const failedItemIds = new Set();

  for (const issue of issues) {
    const errCode = String(issue?.errorCode || '').toLowerCase();
    const desc = String(issue?.description || '').toLowerCase();
    if (issue?.objectId && (errCode.includes('error') || errCode.includes('fail') || errCode.includes('cancel') || desc.includes('cancel') || desc.includes('error'))) {
      failedItemIds.add(String(issue.objectId));
    }
  }

  rawItems.forEach((item, idx) => {
    const orderItemIndex = resolveOrderItemIndex(item, idx);
    if (item?.id) {
      itemIndexById.set(String(item.id), orderItemIndex);
    }
  });

  const shipments = [];
  for (const rawShipment of rawShipments) {
    const rawShipmentItems = Array.isArray(rawShipment?.items) ? rawShipment.items : [];
    const mappedItems = [];
    for (const sItem of rawShipmentItems) {
      const idx = itemIndexById.get(String(sItem?.itemId || sItem?.id || ''));
      if (idx === undefined) continue;
      const qty = Number.isSafeInteger(sItem?.quantity) && sItem.quantity >= 1 ? sItem.quantity : 1;
      mappedItems.push({ orderItemIndex: idx, quantity: qty });
      shippedQtyByIndex.set(idx, (shippedQtyByIndex.get(idx) || 0) + qty);
    }
    if (mappedItems.length === 0) continue;

    const shippedAt = rawShipment?.dispatchDate
      ? normalizeIsoTimestamp(rawShipment.dispatchDate, undefined)
      : undefined;
    const deliveredAt = rawShipment?.deliveredDate
      ? normalizeIsoTimestamp(rawShipment.deliveredDate, undefined)
      : undefined;
    const trackingUrl = sanitizeTrackingUrl(rawShipment?.tracking?.url);

    const shipment = {
      externalShipmentId: String(rawShipment?.id || `ship-${shipments.length + 1}`),
      carrier: String(rawShipment?.carrier?.name || 'Unknown carrier').slice(0, 120),
      trackingNumber: String(rawShipment?.tracking?.number || 'PENDING').slice(0, 200),
      status: mapShipmentStatus(rawShipment?.status, deliveredAt, shippedAt),
      items: mappedItems
    };
    if (orderId) shipment.externalOrderId = orderId;
    if (trackingUrl) shipment.trackingUrl = trackingUrl;
    if (shippedAt) shipment.shippedAt = shippedAt;
    if (deliveredAt) shipment.deliveredAt = deliveredAt;
    shipments.push(shipment);
  }

  const downloadStatus = String(details.downloadAssets || '').toLowerCase();
  const inProdStatus = String(details.inProduction || '').toLowerCase();
  const isOrderCancelled = stageLower === 'cancelled';
  const isAwaitingAssets =
    stageLower === 'draft' ||
    downloadStatus === 'notstarted' ||
    downloadStatus === 'inprogress';

  const lineAllocations = rawItems.map((item, idx) => {
    const orderItemIndex = resolveOrderItemIndex(item, idx);
    const quantity = Number.isSafeInteger(item?.copies) && item.copies >= 1 ? item.copies : 1;
    const itemStatusLower = String(item?.status || '').toLowerCase();
    const shippedQty = shippedQtyByIndex.get(orderItemIndex) || 0;
    const hasFailure =
      failedItemIds.has(String(item?.id || '')) ||
      itemStatusLower === 'cancelled' ||
      itemStatusLower === 'error' ||
      itemStatusLower === 'failed';

    let status;
    if (isOrderCancelled) {
      status = 'cancelled';
    } else if (hasFailure) {
      status = 'failed';
    } else if (shippedQty >= quantity) {
      status = 'dispatched';
    } else if (inProdStatus === 'inprogress' || inProdStatus === 'complete' || (!isAwaitingAssets && stageLower === 'inprogress')) {
      status = 'in_production';
    } else {
      status = 'allocated';
    }

    return {
      orderItemIndex,
      quantity,
      status,
      rawStatus: String(item?.status || stage).slice(0, 128)
    };
  });

  const externalOrderStatus = computeRolledUpOrderStatus({
    isOrderCancelled,
    isAwaitingAssets,
    lineAllocations,
    stageLower
  });

  const externalOrders = orderId && lineAllocations.length > 0
    ? [
        {
          externalOrderId: orderId,
          status: externalOrderStatus,
          rawProviderStatus: stage.slice(0, 200),
          lineAllocations
        }
      ]
    : [];

  return {
    orderId,
    stage,
    isOrderCancelled,
    isAwaitingAssets,
    externalOrderStatus,
    externalOrders,
    shipments,
    issues
  };
}

function computeRolledUpOrderStatus({ isOrderCancelled, isAwaitingAssets, lineAllocations, stageLower }) {
  if (isOrderCancelled) return 'cancelled';
  if (lineAllocations.length === 0) {
    if (stageLower === 'complete') return 'dispatched';
    if (isAwaitingAssets) return 'queued';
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
  if (isAwaitingAssets) return 'queued';
  return 'accepted';
}

function mapProdigiOrderToSubmissionResponse(prodigiOrder, { mode, submissionId, outcome = null }) {
  const mapped = mapProdigiOrderInternals(prodigiOrder);
  const outcomeLower = String(outcome || '').toLowerCase();

  if (mapped.isOrderCancelled || outcomeLower === 'validationfailed' || outcomeLower === 'failure') {
    const firstIssue = mapped.issues[0];
    return {
      contractVersion: CONTRACT_VERSION,
      mode,
      submissionId,
      status: 'rejected',
      externalOrders: [],
      rejectionCode: String(firstIssue?.errorCode || 'SUBMISSION_REJECTED').slice(0, 64),
      rejectionMessage: String(firstIssue?.description || `Prodigi rejected submission (${outcome || mapped.stage})`).slice(0, 500)
    };
  }

  const status = mapped.isAwaitingAssets || outcomeLower === 'createdwithissues'
    ? 'queued'
    : 'accepted';

  const response = {
    contractVersion: CONTRACT_VERSION,
    mode,
    submissionId,
    status,
    externalOrders: mapped.externalOrders
  };
  if (mapped.orderId) {
    response.providerSubmissionRef = mapped.orderId;
  }
  return response;
}

function mapProdigiOrderToSubmissionStatusResponse(prodigiOrder, { mode, submissionId, nowIso = new Date().toISOString() }) {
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
    rawProviderStatus: mapped.stage.slice(0, 200),
    updatedAt: normalizeIsoTimestamp(prodigiOrder?.lastUpdated || prodigiOrder?.created, nowIso)
  };
  if (mapped.orderId) {
    response.providerSubmissionRef = mapped.orderId;
  }
  if (status === 'failed' && mapped.issues.length > 0) {
    const firstIssue = mapped.issues[0];
    if (firstIssue?.errorCode) {
      response.rejectionCode = String(firstIssue.errorCode).slice(0, 64);
    }
    if (firstIssue?.description) {
      response.rejectionMessage = String(firstIssue.description).slice(0, 500);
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
  if (typeof body.error === 'string' && body.error.trim()) {
    parts.push(body.error.trim());
  }
  if (body.failures && typeof body.failures === 'object') {
    for (const [field, entries] of Object.entries(body.failures)) {
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          const msg = typeof entry === 'string' ? entry : (entry?.message || entry?.description || JSON.stringify(entry));
          parts.push(`${field}: ${msg}`);
        }
      } else {
        parts.push(`${field}: ${String(entries)}`);
      }
    }
  }
  if (Array.isArray(body.errors)) {
    for (const err of body.errors) {
      parts.push(typeof err === 'string' ? err : (err?.message || err?.description || JSON.stringify(err)));
    }
  }
  const combined = parts.join('; ').trim();
  return combined || fallbackText || `Prodigi outcome: ${body.outcome || 'Error'}`;
}

function mapProdigiError(statusCode, body, { fallbackCode = 'PRODIGI_ERROR', fallbackText = '', apiKey = '' } = {}) {
  const rawMessage = redactSecret(extractProdigiErrorSummary(body, fallbackText), apiKey);
  const message = rawMessage.slice(0, 480) || 'Prodigi API rejected the request';
  const lower = message.toLowerCase();

  let code = fallbackCode;
  if (statusCode === 401 || statusCode === 403) {
    code = 'INVALID_API_KEY';
  } else if (/\bsku\b/.test(lower) || /\bproduct\b/.test(lower)) {
    code = 'UNKNOWN_SKU';
  } else if (/\bcountry\b/.test(lower) || /\baddress\b/.test(lower) || /\brecipient\b/.test(lower) || /\bpostal\b/.test(lower)) {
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
