'use strict';

class ConnectorError extends Error {
  constructor(message, statusCode = 500, code = 'INTERNAL_ERROR', details = null) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

class ValidationError extends ConnectorError {
  constructor(message, details = null, code = 'VALIDATION_ERROR') {
    super(message, 400, code, details);
  }
}

class UnauthorizedError extends ConnectorError {
  constructor(message, code = 'INVALID_SIGNATURE', details = null) {
    super(message, 401, code, details);
  }
}

class NotFoundError extends ConnectorError {
  constructor(message, code = 'NOT_FOUND', details = null) {
    super(message, 404, code, details);
  }
}

class MethodNotAllowedError extends ConnectorError {
  constructor(message = 'Method not allowed', code = 'METHOD_NOT_ALLOWED') {
    super(message, 405, code);
  }
}

class IdempotencyConflictError extends ConnectorError {
  constructor(message = 'Idempotency-Key was already used with a different payload') {
    super(message, 409, 'IDEMPOTENCY_CONFLICT');
  }
}

class PayloadTooLargeError extends ConnectorError {
  constructor(message = 'Request body exceeds maximum allowed size') {
    super(message, 413, 'PAYLOAD_TOO_LARGE');
  }
}

class ModeMismatchError extends ConnectorError {
  constructor(message, details = null) {
    super(message, 422, 'MODE_MISMATCH', details);
  }
}

class NotImplementedError extends ConnectorError {
  constructor(message = 'Not implemented', code = 'NOT_IMPLEMENTED', details = null) {
    super(message, 501, code, details);
  }
}

class ConfigurationError extends ConnectorError {
  constructor(message, code = 'CONFIGURATION_ERROR', details = null) {
    super(message, 500, code, details);
  }
}

function truncateSafe(value, maxLen) {
  const str = String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!str) return 'Request failed';
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

/**
 * Formats an error into the strict print-lab-connector/v1 ErrorResponse envelope:
 * `{ code, message, mode }`.
 */
function toErrorResponse(err, mode = 'test') {
  const safeMode = mode === 'live' ? 'live' : 'test';
  const code = truncateSafe(
    err instanceof ConnectorError && err.code ? err.code : 'INTERNAL_ERROR',
    64
  );
  const message = truncateSafe(
    err instanceof ConnectorError ? err.message : 'Internal connector error',
    500
  );
  return { code, message, mode: safeMode };
}

module.exports = {
  ConnectorError,
  ValidationError,
  UnauthorizedError,
  NotFoundError,
  MethodNotAllowedError,
  IdempotencyConflictError,
  PayloadTooLargeError,
  ModeMismatchError,
  NotImplementedError,
  ConfigurationError,
  toErrorResponse
};
