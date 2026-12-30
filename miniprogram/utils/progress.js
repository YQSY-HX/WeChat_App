const { call, customerId, prefix } = require('./client');
const KEY = prefix + 'delivery-progress-v1';
const states = {
  awaiting_acceptance: '等待店主接单',
  accepted: '已接单',
  picking: '正在拣货',
  delivering: '正在送往您家',
  delivered: '已送达',
  delivery_failed: '未能交付，请联系门店',
  cancelled: '已取消',
};
function read() {
  const id = customerId();
  const saved = id && wx.getStorageSync(KEY);
  if (!saved || saved.id !== id || !Array.isArray(saved.orders)) return { orders: [], ended: [] };
  return { orders: saved.orders, ended: Array.isArray(saved.ended) ? saved.ended : [] };
}
function label(o) {
  if (o.status === 'cancelled' && o.closeReason === '3分钟未接单')
    return '店主超时未接，订单已取消';
  return states[o.status];
}
function clock(ms) {
  const local = new Date(ms + 8 * 3600000);
  return local.toISOString().slice(11, 16);
}
function steps(o) {
  const stages = ['awaiting_acceptance', 'accepted', 'picking', 'delivering', 'delivered'];
  const index = stages.indexOf(o.status);
  if (o.paymentMode !== 'cod' || index < 0) return [];
  return ['待接单', '已接单', '拣货', '配送', '送达'].map((name, i) => ({
    name,
    done: i <= index,
    current: i === index,
  }));
}
// 保留少量终态版本，拦住晚到的列表或详情响应，不再轮询结束单。
function observe(page, updates) {
  const id = customerId();
  if (!id || page?.hidden || page?.disposed || page?.owner) return;
  const saved = read();
  const { orders: tracked, ended } = saved;
  const before = JSON.stringify(saved);
  const changes = [];
  for (const o of updates) {
    if (
      !o ||
      !o.id ||
      o.paymentMode !== 'cod' ||
      !Object.prototype.hasOwnProperty.call(states, o.status) ||
      (o.userId && o.userId !== id)
    )
      continue;
    if (ended.some((x) => x.id === o.id)) continue;
    const previous = tracked.find((x) => x.id === o.id);
    const version = o.version || 0;
    if (previous && previous.version >= version) continue;
    const terminal = ['delivered', 'cancelled'].includes(o.status);
    if (!previous && terminal) continue;
    if (terminal) ended.push({ id: o.id, version });
    if (previous && previous.status !== o.status) changes.push(o);
    if (previous) Object.assign(previous, { status: o.status, version });
    else tracked.push({ id: o.id, status: o.status, version, createdAt: o.createdAt || 0 });
  }
  const orders = tracked
    .filter((x) => !['delivered', 'cancelled'].includes(x.status))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 20);
  const next = { orders, ended: ended.slice(-40) };
  if (JSON.stringify(next) !== before) wx.setStorageSync(KEY, { id, ...next });
  if (!changes.length || !page) return;
  const update = changes.find((o) => o.status === 'delivered') || changes[0];
  const title = label(update);
  page.setData({
    progressNotice: {
      id: update.id,
      shortId: update.id.slice(-6).toUpperCase(),
      title,
      more: changes.length - 1,
    },
  });
  try {
    wx.showToast({
      title: '订单' + (title.startsWith('已') ? '' : ' · ') + title,
      icon: 'none',
      duration: 2500,
    });
  } catch {}
}
// 通知存储或提示失败不能改变下单结果。
function track(page, orders) {
  try {
    observe(page, orders);
  } catch {
    if (page && !page.hidden && !page.disposed) page.setData({ progressError: true });
  }
}
async function poll(page) {
  if (
    page.owner ||
    page.applyTasks ||
    page.hidden ||
    page.disposed ||
    page.data.offline ||
    page.progressRequest
  )
    return;
  const request = {};
  page.progressRequest = request;
  const valid = () => page.progressRequest === request && !page.hidden && !page.disposed;
  try {
    const id = customerId();
    const ids = read()
      .orders.map((o) => o.id)
      .filter((key) => key !== page.id);
    if (!ids.length) return;
    const result = await call('/api/orders/progress', 'POST', { ids }, id);
    if (!valid() || id !== customerId()) return;
    if (
      !Array.isArray(result.orders) ||
      result.orders.some(
        (o) =>
          !o ||
          !ids.includes(o.id) ||
          !Number.isInteger(o.version) ||
          !Object.prototype.hasOwnProperty.call(states, o.status)
      )
    )
      throw new Error('进度数据不完整');
    page.setData({ progressError: false });
    track(
      page,
      result.orders.map((o) => ({ ...o, paymentMode: 'cod' }))
    );
    if (
      page.data.orders &&
      page.data.orders.length > 20 &&
      result.orders.some((o) =>
        page.data.orders.some((r) => r.id === o.id && r.version < o.version)
      )
    )
      page.setData({ progressRefresh: true });
  } catch {
    if (valid()) page.setData({ progressError: true });
  } finally {
    if (valid()) page.progressRequest = null;
  }
}
function open() {
  const notice = this.data.progressNotice;
  if (!notice) return;
  this.setData({ progressNotice: null });
  if (notice.id !== this.id)
    wx.navigateTo({ url: '/pages/detail/index?id=' + encodeURIComponent(notice.id) });
}
function stop(page) {
  clearInterval(page.progressTimer);
  page.progressRequest = null;
}
function start(page) {
  stop(page);
  page.setData({ progressNotice: null, progressError: false });
  if (page.owner || page.applyTasks) return;
  poll(page);
  page.progressTimer = setInterval(() => poll(page), 10000);
}
module.exports = { start, stop, poll, track, open, steps, clock };
