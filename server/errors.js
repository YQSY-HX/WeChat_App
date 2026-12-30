const codes = {
  400: 'INVALID_INPUT',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'TOO_LARGE',
  429: 'RATE_LIMITED',
  503: 'UNAVAILABLE',
};
class BusinessError extends Error {
  constructor(message, status = 400, code, changes) {
    super(message);
    Object.assign(this, { status, code: code || codes[status] || 'BUSINESS_ERROR', changes });
  }
}
const fail = (message, status, code, changes) => {
  throw new BusinessError(message, status, code, changes);
};
const integer = (value, min, max, label) => {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    fail(`${label}必须为${min}至${max}的整数`);
  return value;
};
const text = (value, max = 100) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
module.exports = { BusinessError, fail, integer, text, isRecord };
