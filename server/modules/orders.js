const { randomUUID } = require('node:crypto');
const { text, fail } = require('../errors');
const delivery = require('./delivery');
const stock = require('./inventory');
const settlement = require('./settlement');
const retries = require('./idempotency');

function audit(s, actor, action, target, now) {
  s.addAudit({ id: randomUUID(), actor, action, target, at: now });
}
function owner(actor) {
  if (actor.role !== 'owner') fail('仅店主可操作', 403);
}
function order(s, actor, id) {
  const o = s.order(id);
  if (!o || (actor.role !== 'owner' && o.userId !== actor.id)) fail('订单不存在', 404);
  return o;
}
function closeOrder(s, o, reason, now) {
  if (!delivery.ACTIVE.includes(o.status)) return;
  stock.release(s, o);
  o.status = 'cancelled';
  o.closeReason = reason;
  o.closedAt = now;
  o.cancelRequested = false;
  audit(s, 'system', 'order_closed', o.id, now);
}
function sweep(s, now) {
  for (const o of s.due(now)) {
    if (o.paymentMode === 'cod' && o.status === 'awaiting_acceptance' && now >= o.acceptDeadline) {
      closeOrder(s, o, '3分钟未接单', now);
      o.version = (o.version || 0) + 1;
      s.saveOrder(o);
    }
  }
}
function create(s, actor, body, now) {
  const { existing, key, submission } = retries.submissionFor(s, actor, body);
  if (existing) return existing;
  const c = s.settings;
  const { address, slot } = delivery.plan(s, body, now);
  const { lines, total } = stock.reserve(s, body.items);
  const order = {
    id: randomUUID(),
    key,
    userId: actor.id,
    createdAt: now,
    acceptDeadline: now + 180000,
    expectedAt: slot ? slot.end : now + c.etaMinutes * 60000,
    status: 'awaiting_acceptance',
    paymentMode: 'cod',
    collectionStatus: 'uncollected',
    collectedAmount: 0,
    originalTotal: total,
    mode: body.mode,
    slotId: slot?.id || '',
    slotStart: slot?.start || null,
    slotEnd: slot?.end || null,
    deliveryLabel: slot?.label || `预计${c.etaMinutes}分钟送达`,
    etaMinutes: c.etaMinutes,
    address,
    missing: body.missing,
    leaveAtDoor: false,
    leaveNote: '',
    lines,
    total,
    deliveryFee: 0,
    cancelRequested: false,
    aftersales: [],
  };
  Object.assign(order, { submission, version: 1 });
  s.addOrder(order);
  audit(s, actor.id, 'order_created', order.id, now);
  return order;
}

function confirmReturn(s, o, body, actor, now) {
  if (o.status !== 'delivery_failed' || body.confirmed !== true)
    fail('请先记录未能交付并核实货物已退回门店');
  const items = stock.returnStock(s, o, body.quantities);
  o.returnRecord = { items, at: now, actor: actor.id };
  o.status = 'cancelled';
  o.closeReason = '未能交付，已退回门店';
  o.closedAt = now;
  o.cancelRequested = false;
}
function apply(s, o, actor, action, body, now) {
  switch (action) {
    case 'cancel':
      if (o.status === 'awaiting_acceptance') closeOrder(s, o, '顾客取消', now);
      else if (['accepted', 'picking', 'delivering', 'delivery_failed'].includes(o.status))
        o.cancelRequested = true;
      else fail('当前订单无法取消');
      return;
    case 'accept':
      if (o.status !== 'awaiting_acceptance') fail('订单不在待接单状态');
      o.status = 'accepted';
      o.acceptedAt = now;
      return;
    case 'reject':
    case 'approve_cancel':
      if (!delivery.ACTIVE.includes(o.status) && o.status !== 'delivery_failed')
        fail('当前订单无法拒绝或取消');
      if (o.deliveryFailures?.length || o.status === 'delivering')
        fail('此前已开始配送，请先登记未能交付或终止改约，退回门店后核实库存');
      if (action === 'approve_cancel' && !o.cancelRequested) fail('顾客未申请取消');
      closeOrder(s, o, action === 'reject' ? '门店无法履约' : '同意取消');
      return;
    case 'deny_cancel':
      if (!o.cancelRequested) fail('没有取消申请');
      if (!text(body.reason)) fail('请填写取消处理说明');
      o.cancelRequested = false;
      o.cancelResolution = text(body.reason);
      return;
    case 'pick':
      if (o.status !== 'accepted') fail('请先接单');
      o.status = 'picking';
      return;
    case 'dispatch':
      if (o.status !== 'picking') fail('请先拣货');
      if (o.cancelRequested) fail('请先处理取消申请');
      o.status = 'delivering';
      return;
    case 'deliver':
      if (o.status !== 'delivering') fail('请先开始配送');
      if (o.cancelRequested) fail('请先处理取消申请');
      if (body.placement && !o.leaveAtDoor) fail('顾客未授权放置');
      if (body.placement && !text(body.note)) fail('请记录放置说明');
      o.status = 'delivered';
      o.deliveredAt = now;
      if (o.deliveryTrial) {
        o.deliveryTrial.triggeredAt = now;
        audit(s, 'system', 'delivery_trial_triggered', o.id, now);
      }
      o.deliveryNote = text(body.note);
      o.deliveryMethod = body.placement ? 'authorized_placement' : 'in_person';
      return;
    case 'cancel_redelivery':
      if (!o.deliveryFailures?.length || !['accepted', 'picking'].includes(o.status))
        fail('仅改约后待配送的订单可终止改约');
      if (!text(body.reason)) fail('请填写终止改约原因');
      o.status = 'delivery_failed';
      o.deliveryFailures.push({ reason: text(body.reason), at: now, actor: actor.id });
      return;
    case 'fail_delivery':
      return delivery.failed(o, actor, body, now);
    case 'reschedule':
      return delivery.reschedule(s, o, actor, body, now);
    case 'return_goods':
      return confirmReturn(s, o, body, actor, now);
    case 'modify':
      return delivery.modify(s, o, actor, body, now);
    case 'replace':
      return stock.replace(s, o, body);
    case 'missing':
      return stock.missing(o, body, now);
    case 'collect':
      return settlement.collect(o, actor, body, now);
    case 'refund':
      return settlement.refund(s, o, actor, body, now);
    case 'aftersale':
      return settlement.applyAfterSale(o, body, now);
    case 'resolve_aftersale':
      return settlement.resolveAfterSale(o, body, now);
    default:
      fail('未知操作');
  }
}
function act(s, actor, id, action, body, now) {
  const o = order(s, actor, id);
  if (o.paymentMode !== 'cod') fail('旧版演示订单仅供查看，请重新下单体验当面付款', 409);
  if (['cancel', 'aftersale'].includes(action)) {
    if (actor.role !== 'customer') fail('请使用下单顾客身份操作', 403);
  } else owner(actor);
  if (retries.replayed(s, o, action, body)) return o;
  apply(s, o, actor, action, body, now);
  o.version = (o.version || 0) + 1;
  s.saveOrder(o);
  audit(s, actor.id, action, id, now);
  return o;
}
module.exports = { audit, owner, order, create, sweep, act };
