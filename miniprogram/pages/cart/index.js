const network = require('../../utils/network');
const progress = require('../../utils/progress');
const api = require('../../utils/api');
const cart = require('../../utils/store');
const { changeSummary, selection, submission } = require('./checkout');

Page({
  openProgress: progress.open,
  openWorkbench() {
    wx.navigateTo({ url: '/pages/admin/index' });
  },
  data: {
    lines: [],
    total: '0.00',
    settings: {},
    slots: [],
    slotIndex: -1,
    buildingIndex: -1,
    name: '',
    phone: '',
    room: '',
    mode: 'now',
    missing: 'refund_missing',
    submitting: false,
    loading: false,
    error: '',
    pending: false,
    selectionNote: '',
    quoteNote: '',
    closed: '',
    immediateBlocked: '',
  },
  onHide() {
    this.hidden = true;
    this.fetching = null;
    if (!this.disposed) this.setData({ loading: false });
    network.stop(this);
  },
  onUnload() {
    this.disposed = true;
    this.onHide();
  },
  onShow() {
    network.start(this);
    this.load();
  },
  shop() {
    wx.switchTab({ url: '/pages/shop/index' });
  },

  async load() {
    if (this.data.submitting || this.data.loading || this.data.offline) return;
    const request = (this.fetching = {});
    this.setData({ loading: true, error: '', pending: !!cart.pending() });
    try {
      const pending = cart.pending();
      if (pending) {
        const result = await api.call(
          '/api/orders/resolve',
          'POST',
          { key: pending.key },
          pending.userId
        );
        if (this.fetching !== request) return;
        this.finish(pending, result && result.order, true);
        if (result.order === null) {
          wx.showModal({
            title: '上次未下单',
            content: '已关闭上次提交。请核对商品和配送信息后重新下单。',
            showCancel: false,
          });
        }
      }
      await this.catalogue(request);
    } catch (e) {
      if (this.fetching !== request) return;
      network.retry(this, e);
      this.setData({
        error:
          e.code === 'CUSTOMER_EXPIRED'
            ? api.message(e) + '。请前往“我的订单”处理。'
            : api.message(e),
      });
    } finally {
      if (this.fetching === request) {
        this.fetching = null;
        this.setData({ loading: false, pending: !!cart.pending() });
      }
    }
  },

  async catalogue(request) {
    const next = await api.request('/api/catalog');
    if (this.hidden || this.disposed || (request && request !== this.fetching)) return;
    network.synced(this);
    network.checkReopening(this, next.dutyBlocked);
    this.catalog = next;
    this.setData(selection(this.data, next));
    this.refresh();
  },

  refresh() {
    const products = this.catalog ? this.catalog.products : [];
    const lines = cart.lines(products);
    const unavailable = Object.keys(cart.cart()).some((id) => !products.some((p) => p.id === id));
    this.setData({
      lines,
      total: api.money(lines.reduce((n, p) => n + p.price * p.quantity, 0)),
      invalid: unavailable || lines.some((l) => l.invalid),
    });
  },

  change(e) {
    if (this.data.submitting || cart.pending()) return;
    const p = this.catalog.products.find((p) => p.id === e.currentTarget.dataset.id);
    if (!p) return;
    cart.change(p.id, Number(e.currentTarget.dataset.delta), p.stock);
    this.refresh();
  },
  clear() {
    if (this.data.submitting || cart.pending()) return;
    cart.clear();
    this.setData({ quoteNote: '' });
    this.refresh();
  },
  field(e) {
    const key = e.currentTarget.dataset.field;
    if (['name', 'phone', 'room'].includes(key)) this.setData({ [key]: e.detail.value });
  },
  mode(e) {
    this.setData({ mode: e.detail.value });
  },
  missing(e) {
    this.setData({ missing: e.detail.value });
  },
  slot(e) {
    this.setData({ slotIndex: Number(e.detail.value), selectionNote: '' });
  },
  building(e) {
    this.setData({ buildingIndex: Number(e.detail.value), selectionNote: '' });
  },

  finish(pending, order, resolving = false) {
    if (
      !(resolving && order === null) &&
      (!order || !order.id || order.key !== pending.key || order.userId !== pending.userId)
    ) {
      throw new Error('未取得匹配的订单，请重新核对上次下单结果');
    }
    if (!cart.complete(pending.key, !!order)) return;
    if (order) progress.track(null, [order]);
    if (this.disposed || this.hidden) return;
    this.setData({ pending: false, quoteNote: '' });
    this.refresh();
    if (order) wx.navigateTo({ url: '/pages/detail/index?id=' + order.id });
  },

  async submit() {
    const d = this.data;
    if (d.submitting || d.loading || d.offline) return;
    if (cart.pending() || d.error) return this.load();
    if (d.closed || (d.mode === 'now' && d.immediateBlocked)) return this.load();
    if (!d.lines.length || d.invalid) return api.error(new Error('请刷新购物车并处理失效商品'));
    const building = d.settings.buildings[d.buildingIndex];
    if (!building) return api.error(new Error('请选择配送楼栋'));
    if (!d.name.trim() || !/^1\d{10}$/.test(d.phone) || !d.room.trim()) {
      return api.error(new Error('请填写收货人、11位手机号和门牌'));
    }
    const slot = d.mode === 'scheduled' ? d.slots[d.slotIndex] : null;
    if (d.mode === 'scheduled' && !slot) return api.error(new Error('请选择有效的预约时段'));
    const body = submission(d, building, slot, api.key('order'));
    this.setData({ submitting: true });
    let pending;
    try {
      const userId = await api.customer();
      // 先持久化标识，后发请求。写入失败就停止，不把收货信息存入本地草稿。
      pending = cart.begin(body.key, userId, body.items);
      const order = await api.call('/api/orders', 'POST', body, userId);
      this.finish(pending, order);
    } catch (e) {
      if (e.code === 'CUSTOMER_EXPIRED') {
        if (pending) cart.complete(pending.key, false);
        this.setData({ error: api.message(e) + '。请前往“我的订单”处理。' });
      } else if (pending && api.rejected(e)) {
        cart.complete(pending.key, false);
        const changes = e.changes && changeSummary(d.lines, e.changes);
        try {
          await this.catalogue();
        } catch (refreshError) {
          this.setData({ error: api.message(refreshError) });
        }
        if (changes) {
          wx.showModal({
            title: '商品信息有变化',
            content: changes + '\n本次未下单，请核对最新商品和总价后重新提交。',
            showCancel: false,
          });
        } else api.error(e);
      } else if (cart.pending()) {
        network.retry(this, e);
        wx.showModal({
          title: '下单结果待核对',
          content: '请点“核对上次下单”，避免重复下单。',
          showCancel: false,
        });
      } else api.error(e);
    } finally {
      if (!this.disposed) this.setData({ submitting: false, pending: !!cart.pending() });
    }
  },
});
