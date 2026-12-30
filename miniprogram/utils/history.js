const { ownerRequest, call } = require('./client');
async function getPage(owner, filter = 'all', before) {
  const path =
    (owner ? '/api/admin/ledger' : '/api/history') +
    '?filter=' +
    encodeURIComponent(filter) +
    (before ? '&before=' + encodeURIComponent(before) : '');
  const response = owner ? await ownerRequest(path) : await call(path);
  if (
    !Array.isArray(response.orders) ||
    !Number.isFinite(response.serverTime) ||
    (owner && !Array.isArray(response.refunds))
  )
    throw new Error('订单列表不完整，请重试');
  return response;
}
module.exports = { getPage };
