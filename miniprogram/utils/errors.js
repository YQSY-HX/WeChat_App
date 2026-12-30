const refusalCodes = {
  400: ['INVALID_INPUT', 'INVALID_JSON', 'WECHAT_CODE_INVALID'],
  401: ['UNAUTHORIZED', 'CUSTOMER_EXPIRED'],
  403: ['FORBIDDEN', 'OWNER_NOT_ALLOWED'],
  404: ['NOT_FOUND'],
  409: [
    'ORDER_CHANGED',
    'STOCK_CHANGED',
    'QUOTE_CHANGED',
    'SLOT_CHANGED',
    'SETTINGS_CHANGED',
    'CONFLICT',
    'CLOSED',
  ],
  413: ['TOO_LARGE'],
  429: ['RATE_LIMITED'],
};
function fromResponse(res) {
  const status = res.statusCode;
  const info = res.data || {};
  const confirmed =
    typeof info.error === 'string' &&
    info.error.trim() &&
    typeof info.code === 'string' &&
    status >= 400 &&
    status < 500 &&
    ((refusalCodes[status] || []).includes(info.code) ||
      (status === 409 && info.code === 'KEY_CONFLICT'));
  const changes =
    confirmed &&
    info.code === 'QUOTE_CHANGED' &&
    Array.isArray(info.changes) &&
    info.changes.every(
      (p) =>
        p && typeof p.name === 'string' && typeof p.spec === 'string' && Number.isInteger(p.price)
    )
      ? info.changes
      : undefined;
  return Object.assign(
    new Error(
      confirmed
        ? info.error
        : status >= 500
          ? '服务暂时不可用，请稍后核对结果'
          : '未能确认操作结果，请刷新核对'
    ),
    {
      status,
      code: confirmed ? info.code : status >= 500 ? 'SERVER_ERROR' : 'INVALID_RESPONSE',
      requestId: info.requestId,
      changes,
      responseError: Boolean(confirmed),
    }
  );
}
function rejected(e) {
  return !!(e.responseError && (refusalCodes[e.status] || []).includes(e.code));
}
function message(e) {
  if (!e || !(e instanceof Error) || e instanceof TypeError || e instanceof SyntaxError)
    return '暂时无法完成，请刷新后再试';
  return e.message || '请稍后重试';
}
function error(e) {
  wx.showModal({ title: '暂时无法完成', content: message(e), showCancel: false });
}
module.exports = { fromResponse, rejected, message, error };
