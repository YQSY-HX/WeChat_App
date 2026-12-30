const network = require('../../utils/network');
const progress = require('../../utils/progress');
const api = require('../../utils/api');
const cart = require('../../utils/store');
const visual = {
  饮料: { shape: 'bottle', tone: 'mint', label: '清爽一刻' },
  奶品冲调: { shape: 'carton', tone: 'cream', label: '日常营养' },
  休闲零食: { shape: 'pouch', tone: 'peach', label: '快乐补给' },
  粮油速食: { shape: 'bag', tone: 'sand', label: '三餐常备' },
  厨房调味: { shape: 'jar', tone: 'sage', label: '厨房好味' },
  日用清洁: { shape: 'box', tone: 'blue', label: '居家日常' },
};
Page({
  openProgress: progress.open,
  openWorkbench() {
    wx.navigateTo({ url: '/pages/admin/index' });
  },
  data: {
    settings: {},
    ready: false,
    loading: false,
    error: '',
    categories: ['全部'],
    category: '全部',
    query: '',
    products: [],
    all: [],
    cartCount: 0,
    cartAmount: '0.00',
    statusText: '正在连接小店',
    categoryTitle: '全部好物',
  },
  onHide() {
    this.hidden = true;
    this.fetching = null;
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
  async load() {
    const request = (this.fetching = {});
    this.setData({ loading: true, error: '' });
    try {
      const c = await api.request('/api/catalog'),
        s = c.settings;
      if (this.fetching !== request) return;
      network.synced(this);
      network.checkReopening(this, c.dutyBlocked);
      const statusText =
        c.closed ||
        (c.immediateBlocked
          ? c.slots.some((slot) => slot.remaining > 0)
            ? '当前仅接受预约'
            : c.immediateBlocked
          : '预计' + s.etaMinutes + '分钟送达');
      this.setData({
        ...c,
        statusText,
        all: c.products,
        categories: ['全部', ...new Set(c.products.map((p) => p.category))],
      });
      if (!this.data.categories.includes(this.data.category)) this.setData({ category: '全部' });
      this.refresh();
    } catch (e) {
      if (this.fetching !== request) return;
      network.retry(this, e);
      this.setData({ error: api.message(e), statusText: '暂时未连接' });
    } finally {
      if (this.fetching === request) {
        this.fetching = null;
        this.setData({ loading: false });
      }
    }
  },
  search(e) {
    this.setData({ query: e.detail.value });
    this.refresh();
  },
  category(e) {
    this.setData({ category: e.currentTarget.dataset.value });
    this.refresh();
  },
  reset() {
    this.setData({ query: '', category: '全部' });
    this.refresh();
  },
  refresh() {
    const quantities = cart.cart();
    const products = this.data.all
      .filter(
        (p) =>
          (this.data.category === '全部' || p.category === this.data.category) &&
          (p.name + p.spec).includes(this.data.query.trim())
      )
      .map((p) => ({
        ...p,
        displayName: p.name.replace(/（测试）$/, ''),
        displayPrice: api.money(p.price),
        quantity: quantities[p.id] || 0,
        ...(visual[p.category] || { shape: 'bag', tone: 'sage', label: '小店好物' }),
      }));
    const selected = this.data.all.filter((p) => quantities[p.id] > 0),
      count = selected.reduce((n, p) => n + quantities[p.id], 0);
    this.setData({
      products,
      categoryTitle: this.data.query
        ? '搜索结果'
        : this.data.category === '全部'
          ? '小店常备好物'
          : this.data.category,
      cartCount: count,
      cartAmount: api.money(selected.reduce((n, p) => n + p.price * quantities[p.id], 0)),
    });
    if (count) wx.setTabBarBadge({ index: 1, text: count > 99 ? '99+' : String(count) });
    else wx.removeTabBarBadge({ index: 1 });
  },
  add(e) {
    if (cart.pending()) return this.checkout();
    const p = this.data.all.find((p) => p.id === e.currentTarget.dataset.id);
    if (!p || !p.stock) return;
    if ((cart.cart()[p.id] || 0) >= p.stock)
      return wx.showToast({ title: '已达可售数量', icon: 'none' });
    cart.change(p.id, 1, p.stock);
    this.refresh();
  },
  subtract(e) {
    if (cart.pending()) return this.checkout();
    const p = this.data.all.find((p) => p.id === e.currentTarget.dataset.id);
    if (p) {
      cart.change(p.id, -1, p.stock);
      this.refresh();
    }
  },
  checkout() {
    wx.switchTab({ url: '/pages/cart/index' });
  },
  admin() {
    wx.navigateTo({ url: '/pages/admin/index' });
  },
});
