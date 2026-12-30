const money = (cents) => (cents / 100).toFixed(2);
function deadlineLabel(deadline, now) {
  if (!deadline) return '';
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  return seconds === 0
    ? '正在核对接单状态'
    : Math.floor(seconds / 60) + '分' + String(seconds % 60).padStart(2, '0') + '秒';
}
function decorate(order, now = Date.now()) {
  const legacy = order.paymentMode !== 'cod';
  const cancelled = order.status === 'cancelled';
  const collected = order.collectionStatus === 'collected';
  const deadline = !legacy && order.status === 'awaiting_acceptance' ? order.acceptDeadline : null;
  const received = order.collectedAmount || 0;
  const refunded = order.refunds
    .filter((r) => r.mode === 'offline' && r.status === 'succeeded')
    .reduce((sum, r) => sum + r.amount, 0);
  const due = legacy || cancelled || collected ? 0 : order.total;
  const net = received - refunded;
  const label = legacy
    ? '旧版演示订单（只读）'
    : cancelled
      ? '已取消，无需付款'
      : collected
        ? refunded
          ? '已收款，已登记退款'
          : '已登记线下收款'
        : '货到付款，尚未收款';
  return {
    ...order,
    legacy,
    collectionLabel: label,
    originalDisplay: money(order.originalTotal === undefined ? order.total : order.originalTotal),
    amount: money(order.total),
    dueDisplay: money(due),
    collectedDisplay: money(received),
    refundedDisplay: money(refunded),
    netDisplay: money(net),
    canRefund: !legacy && collected && net > 0,
    balanceLabel: legacy ? '历史金额' : cancelled ? '无需支付' : collected ? '实付' : '待付',
    balanceDisplay: money(legacy ? order.total : collected ? net : due),
    createdLabel: new Date(order.createdAt).toLocaleString(),
    deadlineLabel: deadlineLabel(deadline, now),
    overdue: Boolean(
      order.expectedAt &&
      now > order.expectedAt &&
      !['delivered', 'cancelled', 'awaiting_payment', 'delivery_failed'].includes(order.status)
    ),
    lines: order.lines.map((l) => ({
      ...l,
      displayPrice: money(l.price),
      remaining: l.quantity - (l.returnedQuantity || 0),
      amount: money(
        (l.replacement ? l.replacement.price : l.price) * (l.quantity - (l.returnedQuantity || 0))
      ),
    })),
    refunds: order.refunds.map((r) => ({
      ...r,
      displayAmount: money(r.amount),
      label: r.mode === 'offline' ? '已登记线下退款' : '旧版模拟退款记录',
    })),
  };
}
module.exports = { decorate, money, deadlineLabel };
