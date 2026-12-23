'use strict';

const { UnauthorizedError } = require('../contract/errors');
const { SIGNATURE_HEADER, DEFAULT_SIGNATURE_TOLERANCE_SECONDS } = require('../contract/schema');
const { verifyConnectorSignature } = require('../contract/hmac');

/**
 * Verifies `X-PicPeak-Lab-Signature` against `req.tenant.outboundSecret`.
 * Must run after `resolveTenant` has attached `req.tenant`.
 *
 * @param {{ toleranceSeconds?: number, nowSeconds?: () => number }} [options]
 */
function createVerifyOutboundHmacMiddleware(options = {}) {
  const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS;
  const getNowSeconds = options.nowSeconds || (() => Math.floor(Date.now() / 1000));

  return function verifyOutboundHmac(req, rawBody) {
    const tenant = req.tenant;
    if (!tenant || typeof tenant.outboundSecret !== 'string' || !tenant.outboundSecret) {
      throw new UnauthorizedError('Tenant outbound secret is unavailable', 'INVALID_SIGNATURE');
    }
    const headerValue = req.headers ? req.headers[SIGNATURE_HEADER] : undefined;
    const signatureHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    const result = verifyConnectorSignature({
      rawBody,
      signatureHeader,
      secret: tenant.outboundSecret,
      nowSeconds: getNowSeconds(),
      toleranceSeconds
    });
    if (!result.valid) {
      throw new UnauthorizedError(`Signature rejected (${result.reason})`, 'INVALID_SIGNATURE');
    }
    req.signatureTimestamp = result.timestamp;
    return result;
  };
}

module.exports = {
  createVerifyOutboundHmacMiddleware
};
