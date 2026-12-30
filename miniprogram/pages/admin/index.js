const network = require('../../utils/network');
const api = require('../../utils/api');
const { blank, numeric, settingsForm } = require('./form');
const watch = require('../../utils/watch');
const { getPage } = require('../../utils/history');
const initial = () => ({
  logged: false,
  ops: null,
  accountId: '',
  offline: false,
  wechat: api.wechat,
  ledger: [],
  ledgerNext: null,
  ledgerLoading: false,
  ledgerError: '',
  taskError: '',
  watchFailures: {},
  urgentCount: 0,
  missed: 0,
  dutyCount: 0,
  dutyEnabled: false,
  settingsChanged: false,
  key: '',
  tab: 'orders',
  settings: {},
  liveSettings: {},
  fields: [],
  buildingsText: '',
  slotStart: '10:00',
  slotEnd: '11:00',
  slotCapacity: '3',
  product: blank(),
  products: [],
  orders: [],
  refunds: [],

  loading: false,
  busy: false,
  dirty: false,
  conflict: false,
  error: '',
  count: 0,
  load: 0,
});

Page({
  data: initial(),
  onShow() {
    this.disposed = false;
    this.hidden = false;
    if (api.ownerToken()) {
      network.start(this);
      this.load();
    } else this.reset();
    clearInterval(this.timer);
    this.timer = setInterval(() => watch.tick(this), 1000);
  },
  onHide() {
    this.hidden = true;
    this.revision = (this.revision || 0) + 1;
    this.fetching = false;
    this.ledgerRequest = null;
    if (!this.disposed) this.setData({ ledgerLoading: false, loading: false });
    network.stop(this);
    clearInterval(this.timer);
  },
  onUnload() {
    this.disposed = true;
    this.onHide();
  },
  clearOwnerView() {
    if (!this.disposed) this.reset();
  },
  ownerExpired() {
    this.reset();
    this.setData({ error: '登录已失效，请重新登录' });
  },
  key(e) {
    this.setData({ key: e.detail.value });
  },
  async account() {
    if (!api.wechat || this.data.busy || this.data.logged) return;
    this.setData({ busy: true, accountId: '' });
    try {
      const account = await api.call('/api/wechat/account');
      if (!/^wx-[a-f0-9]{64}$/.test(account.id) || account.id !== api.customerId())
        throw new Error('微信身份未确认，请重新进入');
      if (!this.disposed && !this.hidden && !this.data.logged)
        this.setData({ accountId: account.id });
    } catch (e) {
      if (!this.disposed && !this.hidden) api.error(e);
    } finally {
      if (!this.disposed) this.setData({ busy: false });
    }
  },
  async login() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      await api.login(this.data.key, () => !this.disposed && !this.hidden);
      if (this.disposed || this.hidden) return;
      this.setData({ key: '' });
      network.start(this);
      await this.load();
    } catch (e) {
      if (!this.disposed) api.error(e);
    } finally {
      if (!this.disposed) this.setData({ busy: false, key: '' });
    }
  },
  reset() {
    this.revision = (this.revision || 0) + 1;
    this.fetching = false;
    network.stop(this);
    watch.reset();
    this.ledgerRequest = null;
    this.setData(initial());
  },
  async logout() {
    const revoke = api.ownerRequest('/api/session/logout', 'POST', {});
    api.clearOwner();
    this.reset();
    try {
      await revoke;
    } catch (e) {
      if (e.status !== 401) wx.showToast({ title: '本机已退出，服务端注销未确认', icon: 'none' });
    }
  },
  setForm(settings) {
    this.setData(settingsForm(settings));
  },
  applyTasks(snapshot) {
    // 待办只更新在线开关。配置变化时提醒重新载入，不覆盖店主当前的草稿。
    const latest = this.data.liveSettings;
    if (!latest || latest.version === snapshot.settingsVersion) return;
    if (this.data.dirty)
      this.setData({ conflict: this.data.settings.version !== snapshot.settingsVersion });
    this.setData({
      liveSettings: {
        ...latest,
        enabled: snapshot.enabled,
        pause: snapshot.pause,
        requireDuty: !!snapshot.requireDuty,
      },
      settingsChanged: true,
    });
  },
  applySettings(latest) {
    this.setData({ liveSettings: latest, settingsChanged: false });
    if (this.data.dirty) {
      this.setData({ conflict: this.data.settings.version !== latest.version });
    } else this.setForm(latest);
  },
  discardDraft() {
    wx.showModal({
      title: '重新载入门店设置',
      content: '放弃本页未保存的修改，载入最新配置？',
      success: (r) => {
        if (!r.confirm || !this.data.logged) return;
        this.setForm(this.data.liveSettings);
        this.load();
      },
    });
  },
  async load(quiet = false) {
    if (this.disposed || this.hidden || this.data.offline) return;
    if (quiet === true) return watch.poll(this);
    const token = api.ownerToken();
    if (!token) return this.reset();
    watch.invalidate(this);
    const revision = (this.revision = (this.revision || 0) + 1);
    this.fetching = true;
    this.setData({ loading: true });
    try {
      const a = await api.ownerRequest('/api/admin/workbench');
      if (this.disposed || revision !== this.revision || token !== api.ownerToken()) return;
      if (!a.settings || !Array.isArray(a.products) || !a.tasks)
        throw new Error('工作台数据不完整，请刷新');
      if (this.data.offline) return;
      watch.validate(a.tasks);
      if (!!a.settings.requireDuty !== !!a.tasks.requireDuty)
        throw new Error('值守设置不一致，请重新刷新');
      network.synced(this);
      this.applySettings(a.settings);
      this.setData({
        logged: true,
        accountId: '',
        ops: a.ops || null,
        products: a.products.map((p) => ({ ...p, priceLabel: api.money(p.price) })),
        error: '',
      });
      await watch.apply(this, a.tasks);
      if (this.disposed || revision !== this.revision || token !== api.ownerToken()) return;
      if (this.data.tab === 'refunds') await this.loadLedger();
    } catch (e) {
      if (revision !== this.revision) return;
      network.retry(this, e);
      if (!api.ownerToken()) this.reset();
      this.setData({ error: api.message(e) });
    } finally {
      if (revision === this.revision) {
        this.fetching = false;
        this.setData({ loading: false });
      }
    }
  },
  async loadLedger(more = false) {
    const token = api.ownerToken();
    if (!token || !this.data.logged || this.disposed || this.hidden) return;
    const append = more === true;
    if (append && (!this.data.ledgerNext || this.data.ledgerLoading)) return;
    const request = {};
    this.ledgerRequest = request;
    this.setData({ ledgerLoading: true, ledgerError: '' });
    try {
      const batch = await getPage(true, 'all', append ? this.data.ledgerNext : null);
      if (request !== this.ledgerRequest || token !== api.ownerToken() || this.disposed) return;
      const rows = batch.orders.map((o) => api.decorate(o, batch.serverTime));
      const refunds = batch.refunds.map((r) => ({ ...r, amountLabel: api.money(r.amount) }));
      this.setData({
        ledger: append ? this.data.ledger.concat(rows) : rows,
        refunds: append ? this.data.refunds.concat(refunds) : refunds,
        ledgerNext: batch.next,
      });
    } catch (e) {
      if (this.ledgerRequest !== request || this.disposed) return;
      if (!api.ownerToken()) return this.ownerExpired();
      this.setData({ ledgerError: api.message(e) });
    } finally {
      if (this.ledgerRequest === request && !this.disposed) this.setData({ ledgerLoading: false });
    }
  },
  moreLedger() {
    return this.loadLedger(true);
  },
  tab(e) {
    const tab = e.currentTarget.dataset.tab;
    this.setData({ tab });
    if (tab === 'refunds') return this.loadLedger();
    if (this.data.settingsChanged || tab === 'products') return this.load();
  },
  open(e) {
    wx.navigateTo({ url: '/pages/detail/index?id=' + e.currentTarget.dataset.id + '&owner=1' });
  },
  draft(patch) {
    if (!this.data.busy) this.setData({ ...patch, dirty: true });
  },
  field(e) {
    const key = e.currentTarget.dataset.key;
    const value = numeric.includes(key) ? Number(e.detail.value) : e.detail.value;
    this.draft({
      settings: { ...this.data.settings, [key]: value },
      fields: this.data.fields.map((f) => (f.key === key ? { ...f, value } : f)),
    });
  },
  buildings(e) {
    this.draft({ buildingsText: e.detail.value });
  },
  requireDuty(e) {
    this.draft({ 'settings.requireDuty': e.detail.value });
  },
  bookingWithinHours(e) {
    this.draft({ 'settings.bookingWithinHours': e.detail.value });
  },
  enabled(e) {
    this.draft({ 'settings.enabled': e.detail.value });
  },
  pause(e) {
    this.draft({ 'settings.pause': e.detail.value });
  },
  slotField(e) {
    const key = e.currentTarget.dataset.key;
    if (['slotStart', 'slotEnd', 'slotCapacity'].includes(key))
      this.setData({ [key]: e.detail.value });
  },
  addSlot() {
    const d = this.data;
    this.draft({
      'settings.slots': [
        ...d.settings.slots,
        { start: d.slotStart, end: d.slotEnd, capacity: Number(d.slotCapacity) },
      ],
    });
  },
  removeSlot(e) {
    this.draft({
      'settings.slots': this.data.settings.slots.filter(
        (_, i) => i !== Number(e.currentTarget.dataset.index)
      ),
    });
  },
  async toggleImmediate(event) {
    const live = this.data.liveSettings;
    if (this.data.settingsChanged) {
      await this.load();
      return api.error(new Error('门店设置已变化，请核对后再操作'));
    }
    if (!live.enabled || live.pause === 'all') return;
    if (event && event.currentTarget.dataset.pause !== live.pause) {
      return api.error(new Error('接单状态已更新，请核对后再操作'));
    }
    await this.mutate(
      '/api/admin/settings',
      'PUT',
      {
        version: live.version,
        pause: live.pause === 'none' ? 'immediate' : 'none',
      },
      true
    );
  },
  async saveSettings() {
    if (this.data.conflict) return api.error(new Error('请重新载入最新门店设置，再核对并保存'));
    await this.mutate('/api/admin/settings', 'PUT', {
      ...this.data.settings,
      buildings: this.data.buildingsText
        .split(/[\n,，]/)
        .map((x) => x.trim())
        .filter(Boolean),
    });
  },
  async mutate(path, method, data, quick = false) {
    if (this.data.offline) {
      api.error(new Error('网络已断开，请重新连接后保存'));
      return false;
    }
    if (this.data.busy || !this.data.logged) return false;
    watch.invalidate(this);
    const token = api.ownerToken();
    this.revision = (this.revision || 0) + 1;
    this.fetching = false;
    this.setData({ busy: true, loading: false });
    try {
      const result = await api.ownerRequest(path, method, data);
      if (this.disposed || token !== api.ownerToken()) return false;
      if (
        !result ||
        !Number.isInteger(result.version) ||
        (path === '/api/admin/settings'
          ? !Array.isArray(result.buildings) || !Array.isArray(result.slots)
          : !result.id)
      )
        throw new Error('保存结果未确认，请刷新后核对');
      if (path === '/api/admin/settings') {
        if (quick && this.data.dirty && this.data.settings.version === data.version) {
          this.setData({ 'settings.pause': result.pause, 'settings.version': result.version });
        } else if (!quick) this.setForm(result);
        this.applySettings(result);
      }
      await this.load();
      if (token !== api.ownerToken()) return false;
      wx.showToast({
        title: quick
          ? result.pause === 'immediate'
            ? '即时接单已暂停'
            : '即时接单已恢复'
          : '已保存',
      });
      return true;
    } catch (e) {
      if (!api.ownerToken()) this.reset();
      if (token !== api.ownerToken()) return false;
      if (e.status === 409 || !api.rejected(e)) await this.load();
      api.error(e);
      return false;
    } finally {
      if (token === api.ownerToken()) this.setData({ busy: false });
    }
  },
  productField(e) {
    const key = e.currentTarget.dataset.key;
    if (['name', 'spec', 'category', 'image', 'price', 'stock'].includes(key))
      this.setData({ [`product.${key}`]: e.detail.value });
  },
  productActive(e) {
    this.setData({ 'product.active': e.detail.value });
  },
  edit(e) {
    const p = this.data.products.find((p) => p.id === e.currentTarget.dataset.id);
    this.setData({ product: { ...p, price: api.money(p.price), stock: String(p.stock) } });
    wx.pageScrollTo({ scrollTop: 0 });
  },
  newProduct() {
    this.setData({ product: blank() });
  },
  async saveProduct() {
    const p = this.data.product;
    if (!/^\d+(\.\d{1,2})?$/.test(p.price))
      return api.error(new Error('售价请输入最多两位小数的金额'));
    if (!/^\d+$/.test(p.stock)) return api.error(new Error('库存请输入非负整数'));
    if (
      await this.mutate('/api/admin/products', 'POST', {
        ...p,
        price: Math.round(Number(p.price) * 100),
        stock: Number(p.stock),
      })
    )
      this.setData({ product: blank() });
  },
});
