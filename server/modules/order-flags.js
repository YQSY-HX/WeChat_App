const { ACTIVE } = require('./delivery');

// 收款账本和前台待办有不同口径。已收款的待处理售后仍需提醒店主。
function orderFlags(o) {
  const cod = o.paymentMode === 'cod';
  const uncollected = o.collectionStatus !== 'collected';
  const delivering = cod && ACTIVE.includes(o.status);
  const scheduled = delivering && o.mode === 'scheduled';
  return {
    // 即时订单起点为 0，未占用配送名额的订单不进入容量索引。
    capacityStart: scheduled ? o.slotStart : delivering ? 0 : null,
    capacityEnd: scheduled ? o.slotEnd : null,
    active: cod && o.status !== 'cancelled' && (o.status !== 'delivered' || uncollected),
    attention:
      cod &&
      (delivering ||
        o.status === 'delivery_failed' ||
        (o.status === 'delivered' &&
          (uncollected || (o.aftersales || []).some((a) => a.status === 'pending')))),
  };
}
module.exports = { orderFlags };
