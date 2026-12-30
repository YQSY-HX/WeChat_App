const network = require('../../utils/network');
const progress = require('../../utils/progress');
const api = require('../../utils/api');
const cart = require('../../utils/store');
const { getPage } = require('../../utils/history');
function decorateOrder(o, now) {
  const lines = o.lines.filter((l) => l.quantity > (l.returnedQuantity || 0));
  const summary =
    lines
      .map(
        (l) =>
          (l.replacement || l).name.replace(/（测试）$/, '') +
          ' ×' +
          (l.quantity - (l.returnedQuantity || 0))
      )
      .join('、') || '整单缺货';
  return {
    ...api.decorate(o, now),
    summary,
    shortId: o.id.slice(-8).toUpperCase(),
    active: o.active,
  };
}

Page({
  openProgress: progress.open,
  openWorkbench() {
    wx.navigateTo({ url: '/pages/admin/index' });
  },
  data: {
    orders: [],
    next: null,

    filter: 'all',
    loading: false,
    error: '',
    activeCount: 0,
    expired: false,
  },
  onShow() {
    this.disposed = false;
    network.start(this);
    this.load();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (!this.data.offline && !this.data.expired && this.data.orders.length <= 20)
        this.load(true);
    }, 10000);
  },
  onHide() {
    this.hidden = true;
    this.fetching = null;
    if (!this.disposed) this.setData({ loading: false });
    network.stop(this);
    clearInterval(this.timer);
  },
  onUnload() {
    this.disposed = true;
    this.onHide();
  },
  async load(quiet = false, more = false) {
    if (this.disposed || ((quiet === true || more) && this.fetching)) return;
    const request = {};
    this.fetching = request;
    if (quiet !== true) this.setData({ loading: true });
    try {
      const batch = await getPage(false, this.data.filter, more ? this.data.next : null);
      if (this.disposed || this.fetching !== request) return;
      const rows = batch.orders.map((o) => decorateOrder(o, batch.serverTime));
      progress.track(this, batch.orders);
      const orders = more ? this.data.orders.concat(rows) : rows;
      this.setData({
        orders,

        progressRefresh: (more && this.data.progressRefresh) || false,
        next: batch.next,
        activeCount: batch.activeCount,
        error: '',
        expired: false,
      });
    } catch (e) {
      if (this.fetching !== request || this.disposed) return;
      const expired = e.code === 'CUSTOMER_EXPIRED';
      if (expired || e.status === 401) this.setData({ orders: [], activeCount: 0, next: null });
      this.setData({ error: api.message(e), expired });
    } finally {
      if (this.fetching === request && !this.disposed) {
        this.fetching = null;
        this.setData({ loading: false });
      }
    }
  },
  more() {
    if (this.data.next) return this.load(false, true);
  },
  newIdentity() {
    if (api.wechat || !this.data.expired || this.fetching) return;
    const pending = cart.pending();
    wx.showModal({
      title: '新建本机测试身份？',
      content:
        '旧订单仍保存在门店，新身份无法查看。' +
        (pending
          ? '尚有提交结果未确认。请先与店主核对，确认后将清空本次购物车。'
          : '请先与店主核对历史订单。'),
      confirmText: '已核对',
      success: (r) => {
        if (!r.confirm || !this.data.expired || this.fetching) return;
        if (pending) cart.complete(pending.key, true);
        this.setData({ progressNotice: null, progressRefresh: false });
        for (const key of [
          'customer-token',
          'customer-id',
          'customer-refresh',
          'delivery-progress-v1',
        ])
          wx.removeStorageSync(key);
        this.load();
      },
    });
  },
  filter(e) {
    this.setData({
      filter: e.currentTarget.dataset.filter,
      orders: [],
      next: null,
    });
    return this.load();
  },
  open(e) {
    wx.navigateTo({ url: '/pages/detail/index?id=' + e.currentTarget.dataset.id });
  },
  shop() {
    wx.switchTab({ url: '/pages/shop/index' });
  },
});
