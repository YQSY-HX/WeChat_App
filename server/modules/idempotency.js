const { createHash } = require('node:crypto');
const { text, fail } = require('../errors');
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function requestKey(key) {
  if (typeof key !== 'string' || !key.trim() || key !== key.trim() || key.length > 100)
    fail('请提供有效的操作标识');
  return key;
}
// 只对本次顾客确认的内容取摘要。改址、调价、缺货等后续变化不影响原请求重试。
function submissionDigest(body) {
  const a = body.address || {};
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100)
    fail('请选择商品');
  const items = body.items
    .map((item) => {
      if (!item || typeof item.id !== 'string') fail('商品格式不正确');
      return [item.id, item.quantity, item.price, item.name, item.spec];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return digest([
    items,
    text(a.name, 30),
    a.phone,
    a.building,
    text(a.room, 60),
    body.missing,
    body.leaveAtDoor,
    body.mode,
    body.mode === 'scheduled' ? [body.slotId, body.slotEnd] : null,
  ]);
}
function operationDigest(action, body) {
  return digest(
    action === 'missing'
      ? [body.productId, body.quantity, body.customerConfirmed === true, text(body.reason)]
      : [body.amount, text(body.reason), body.confirmed === true]
  );
}

function submissionFor(s, actor, body) {
  const key = requestKey(body.key);
  const submission = submissionDigest(body);
  const existing = s.submitted(actor.id, key);
  if (existing) {
    if (existing.submission !== submission)
      fail('该标识已有不同内容的订单，请核对原订单', 409, 'KEY_CONFLICT');
    return { existing };
  }
  if (s.isClosed(digest([actor.id, key]))) fail('此次提交已关闭，请核对后重新提交', 409, 'CLOSED');
  return { key, submission };
}
function resolveSubmission(s, actor, key) {
  requestKey(key);
  const found = s.submitted(actor.id, key);
  if (found) return found;
  // 核对与封存同一事务完成。即使原请求迟到，也不会在顾客重新下单后生效。
  const marker = digest([actor.id, key]);
  s.closeSubmission(marker);
  return null;
}
function resolveOperation(s, o, action, key) {
  requestKey(key);
  if (!['missing', 'refund'].includes(action)) fail('无法核对该操作');
  if (action === 'refund') {
    const refund = s.refund(o.id, key);
    if (refund?.mode === 'offline' && refund.status === 'succeeded') return true;
  }
  const previous = s.operation(o.id, action, key);
  if (!previous) s.addOperation(o.id, { key, action, closed: true });
  return Boolean(previous && !previous.closed);
}

// 必须先识别同一次操作，再比较订单版本。成功后的重试带着旧版本号。
function replayed(s, o, action, body) {
  const guarded = action === 'missing' || action === 'refund';
  if (guarded) {
    if (action === 'refund' && o.collectionStatus !== 'collected') fail('尚未收款，无需退款');
    const key = requestKey(body.key);
    const signature = operationDigest(action, body);
    const prior = s.operation(o.id, action, key);
    if (prior) {
      if (prior.closed) fail('该操作已关闭，请核对订单', 409, 'CLOSED');
      if (prior.signature !== signature) fail('同一操作标识不能更改内容', 409, 'KEY_CONFLICT');
      return true;
    }
    // 写入与业务变化同一事务。版本或内容校验失败时一起回滚。
    if (action === 'refund') {
      // 兼容旧库里还没有 operations 记录的线下退款。
      const previous = s.refund(o.id, key);
      if (previous) {
        if (previous.amount !== body.amount || previous.reason !== text(body.reason))
          fail('同一退款记录标识不能更换内容', 409, 'KEY_CONFLICT');
        if (
          body.confirmed !== true ||
          previous.mode !== 'offline' ||
          previous.status !== 'succeeded'
        )
          fail('请核对原退款记录', 409, 'KEY_CONFLICT');
        return true;
      }
    }
    s.addOperation(o.id, { key, action, signature });
  }
  // 同一笔全额收款重复回传，不因首次成功已更新版本而提示失败。
  if (
    action === 'collect' &&
    o.collectionStatus === 'collected' &&
    o.collectionMethod === body.method &&
    o.collectedAmount === body.amount &&
    body.confirmed === true
  )
    return true;
  if (
    (guarded ||
      ['fail_delivery', 'cancel_redelivery', 'reschedule', 'return_goods'].includes(action) ||
      body.version !== undefined) &&
    body.version !== (o.version || 0)
  ) {
    fail('订单已更新，请核对最新状态后再操作', 409, 'ORDER_CHANGED');
  }
  return false;
}
module.exports = { submissionFor, resolveSubmission, resolveOperation, replayed };
