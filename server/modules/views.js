const { fail } = require('../errors');
const { orderFlags } = require('./order-flags');
const { immediateLoad } = require('./delivery');
const STATUS = {
  awaiting_payment: '待付款',
  awaiting_acceptance: '待店主接单',
  accepted: '已接单',
  picking: '拣货中',
  delivering: '配送中',
  delivered: '已送达',
  cancelled: '已取消',
  delivery_failed: '未能交付，待处理',
};
function publicOrder(s, o, refunds) {
  const { submission, operations, deliveryTrial, ...visible } = o;
  return {
    ...visible,
    version: o.version || 0,
    refunds: refunds || s.refundsFor(o.id),
    statusLabel: STATUS[o.status],
  };
}
function list(s, actor) {
  const byOrder = new Map();
  for (const r of s.refundList(actor)) {
    if (!byOrder.has(r.orderId)) byOrder.set(r.orderId, []);
    byOrder.get(r.orderId).push(r);
  }
  return s.orderList(actor).map((o) => publicOrder(s, o, byOrder.get(o.id) || []));
}
function tasks(s, now) {
  // 前台值守只取处理顺序、倒计时和状态，不下发历史订单、联系方式和商品明细。
  const orders = s.tasks.map((o) => ({
    id: o.id,
    version: o.version || 0,
    status: o.status,
    statusLabel: STATUS[o.status],
    createdAt: o.createdAt,
    mode: o.mode,
    slotStart: o.slotStart,
    deliveryLabel: o.deliveryLabel,
    expectedAt: o.expectedAt,
    acceptDeadline: o.acceptDeadline,
    cancelRequested: o.cancelRequested,
    afterSale: o.aftersales.some((a) => a.status === 'pending'),
    amount: o.total,
    uncollected: o.status === 'delivered' && o.collectionStatus !== 'collected',
  }));
  return {
    orders,
    serverTime: now,
    immediateLoad: immediateLoad(s, now),
    settingsVersion: s.settings.version ?? 0,
    requireDuty: !!s.settings.requireDuty,
    dutyCount: s.dutyCount,
    missed: s.todayTimeouts(now),
    prepareMinutes: s.settings.prepareMinutes,
    enabled: s.settings.enabled,
    pause: s.settings.pause,
  };
}

// 游标用上页末笔订单号。新订单使用更大的入库序号，翻页时不会挤动已显示的数据。
function history(s, actor, now, { before = '', filter = 'all', limit = 20 } = {}) {
  if (
    !['all', 'active', 'closed'].includes(filter) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    fail('分页参数无效');
  const { batch, activeCount } = s.page(actor, before, filter, limit);
  const more = batch.length > limit;
  if (more) batch.pop();
  const refunds = s.pageRefunds(batch);
  const orders = batch.map((o) => {
    const r = refunds.filter((r) => r.orderId === o.id);
    const {
      id,
      paymentMode,
      createdAt,
      mode,
      deliveryLabel,
      status,
      total,
      originalTotal,
      collectionStatus,
      collectedAmount,
      cancelRequested,
      acceptDeadline,
      expectedAt,
    } = o;
    const { building, room } = o.address || {};
    return {
      id,
      paymentMode,
      createdAt,
      mode,
      deliveryLabel,
      status,
      statusLabel: STATUS[status],
      total,
      originalTotal,
      collectionStatus,
      collectedAmount,
      cancelRequested,
      acceptDeadline,
      expectedAt,
      version: o.version || 0,
      deliveredAt: o.deliveredAt,
      closeReason: o.closeReason,
      active: orderFlags(o).active,
      address: { building, room },
      refunds: r.map(({ id, mode, amount, status }) => ({ id, mode, amount, status })),
      lines:
        actor.role === 'owner'
          ? []
          : o.lines.map(({ productId, name, quantity, price, returnedQuantity, replacement }) => ({
              productId,
              name,
              quantity,
              price,
              returnedQuantity,
              replacement: replacement && { name: replacement.name, price: replacement.price },
            })),
    };
  });
  return {
    serverTime: now,
    orders,
    next: more ? batch.at(-1).id : null,
    activeCount,
    ...(actor.role === 'owner'
      ? {
          refunds: refunds.map(({ id, orderId, amount, reason, mode, status }) => ({
            id,
            orderId,
            amount,
            reason,
            mode,
            status,
          })),
        }
      : {}),
  };
}
module.exports = { publicOrder, list, tasks, history };
