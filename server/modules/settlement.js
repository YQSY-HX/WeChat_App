const { randomUUID } = require('node:crypto');
const { text, fail, integer } = require('../errors');
function collect(o, actor, body, now) {
  if (o.status !== 'delivered') fail('请先确认当面送达，再登记实际收款');
  if (!['cash', 'wechat', 'alipay'].includes(body.method) || body.confirmed !== true)
    fail('请先核实已收到款项并选择收款方式');
  if (body.amount !== o.total) fail('收款金额必须等于订单应收金额');
  if (o.collectionStatus === 'collected') fail('该订单已登记收款，不能更换方式');
  o.collectedAmount = o.total;
  o.collectionStatus = 'collected';
  o.collectionMethod = body.method;
  o.collectedAt = now;
  o.collector = actor.id;
}

function refund(s, o, actor, body, now) {
  if (!text(body.reason) || body.confirmed !== true || !text(body.key))
    fail('请确认已在线下退还款项，并填写原因和记录标识');
  const amount = integer(body.amount, 1, o.collectedAmount, '线下退款金额');
  const reserved = s
    .refundsFor(o.id)
    .filter((r) => r.status !== 'failed')
    .reduce((n, r) => n + r.amount, 0);
  if (reserved + amount > o.collectedAmount) fail('退款总额超过实际收款金额');
  const refund = {
    id: randomUUID(),
    orderId: o.id,
    amount,
    reason: text(body.reason),
    status: 'succeeded',
    mode: 'offline',
    key: body.key,
    recordedBy: actor.id,
    createdAt: now,
    updatedAt: now,
    attempts: 0,
  };
  s.addRefund(refund);
  return refund;
}

function applyAfterSale(o, body, now) {
  if (o.status !== 'delivered') fail('送达后可申请售后，配送问题请联系门店');
  if (!text(body.reason, 500)) fail('请填写售后原因');
  if (
    !Array.isArray(body.productIds) ||
    !body.productIds.length ||
    body.productIds.some((id) => !o.lines.some((l) => l.productId === id))
  )
    fail('请选择订单商品');
  if (o.aftersales.some((a) => a.status === 'pending')) fail('已有待处理售后申请');
  const photos = body.photos || [];
  if (
    !Array.isArray(photos) ||
    photos.length > 3 ||
    photos.some((url) => typeof url !== 'string' || !/^media:[a-f0-9-]{36}$/.test(url))
  )
    fail('最多上传3张售后图片');
  o.aftersales.push({
    id: randomUUID(),
    reason: text(body.reason, 500),
    productIds: [...new Set(body.productIds)],
    photos,
    status: 'pending',
    createdAt: now,
  });
}
function resolveAfterSale(o, body, now) {
  const a = o.aftersales.find((a) => a.id === body.requestId && a.status === 'pending');
  if (!a || !text(body.note)) fail('请选择待处理售后并填写结果');
  a.status = 'resolved';
  a.note = text(body.note);
  a.resolvedAt = now;
}
module.exports = { collect, refund, applyAfterSale, resolveAfterSale };
