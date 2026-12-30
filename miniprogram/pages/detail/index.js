const network = require('../../utils/network');
const progress = require('../../utils/progress');
const { clearPreviews } = require('../../utils/media');
const watch = require('../../utils/watch');
const { deadlineLabel } = require('../../utils/order-view');
const dialogs = require('./dialogs');
const api = require('../../utils/api');
Page({
  openProgress: progress.open,
  subscribe: require('../../utils/subscription').subscribe,
  openWorkbench() {
    if (this.owner && typeof getCurrentPages === 'function' && getCurrentPages().length > 1)
      return wx.navigateBack({ delta: 1 });
    wx.navigateTo({ url: '/pages/admin/index' });
  },
  data: {
    order: null,
    owner: false,
    loading: false,
    busy: false,
    error: '',
    count: 0,
    taskError: '',
    pending: false,
    resultNote: '',
    subscription: null,
    subscribing: false,
    subscribeNote: '',
  },
  onLoad(q) {
    this.id = q.id;
    this.owner = q.owner === '1';
    this.pendingKey = api.prefix + 'pending-operation-' + this.id;
    this.setData({ owner: this.owner, pending: !!this.unconfirmed() });
  },
  onShow() {
    this.hidden = false;
    if (this.owner && this.loadedToken && this.loadedToken !== api.ownerToken())
      this.clearOwnerView();
    if (this.owner && !api.ownerToken()) return this.ownerExpired();
    network.start(this);
    this.load();
    clearInterval(this.timer);
    clearInterval(this.countdown);
    this.timer = setInterval(() => {
      if (!this.data.offline) this.load(true);
    }, 5000);
    this.countdown = setInterval(() => {
      const o = this.data.order;
      if (o && o.status === 'awaiting_acceptance' && !o.legacy && this.syncedAt) {
        this.setData({
          'order.deadlineLabel': deadlineLabel(
            o.acceptDeadline,
            this.serverTime + Math.max(0, Date.now() - this.syncedAt)
          ),
        });
      }
    }, 1000);
  },
  onHide() {
    this.subscriptionAttempt = null;
    if (!this.disposed) this.setData({ subscribing: false });
    this.hidden = true;
    this.revision = (this.revision || 0) + 1;
    this.fetching = false;
    network.stop(this);
    clearInterval(this.timer);
    clearInterval(this.countdown);
  },
  onUnload() {
    this.disposed = true;
    this.onHide();
    clearPreviews(this.previews);
  },
  clearOwnerView() {
    if (!this.owner || this.disposed) return;
    this.loadedToken = null;
    clearPreviews(this.previews);
    this.setData({ order: null, count: 0, resultNote: '', taskError: '' });
  },
  ownerExpired() {
    this.onHide();
    this.clearOwnerView();
    this.setData({ order: null, count: 0, loading: false, error: '登录已失效，请返回后重新登录' });
  },
  unconfirmed() {
    return this.owner && wx.getStorageSync(this.pendingKey);
  },
  request(path, method = 'GET', body) {
    return this.owner ? api.ownerRequest(path, method, body) : api.call(path, method, body);
  },
  showOrder(order, serverTime) {
    if (
      !order ||
      order.id !== this.id ||
      !Number.isInteger(order.version) ||
      !Array.isArray(order.lines) ||
      !Array.isArray(order.refunds)
    )
      throw new Error('订单信息不完整，请刷新核对');
    if (this.data.order && order.version < this.data.order.version) return;
    if (this.owner) this.loadedToken = api.ownerToken();
    if (Number.isFinite(serverTime)) {
      this.syncedAt = Date.now();
      this.serverTime = serverTime;
    }
    const now = this.syncedAt
      ? this.serverTime + Math.max(0, Date.now() - this.syncedAt)
      : Date.now();
    const view = api.decorate(order, now);
    this.setData({
      order: view,
      steps: progress.steps(order),
      arrived: order.deliveredAt ? progress.clock(order.deliveredAt) : '',
      error: '',
    });
    if (!this.owner) progress.track(this, [order]);
  },
  async load(quiet = false) {
    if (this.owner && !api.ownerToken()) return this.ownerExpired();
    if (this.hidden || this.fetching || this.data.busy || this.disposed || this.data.subscribing)
      return;
    const revision = (this.revision = (this.revision || 0) + 1);
    const ownerToken = api.ownerToken();
    const valid = () =>
      !this.disposed &&
      revision === this.revision &&
      (!this.owner || ownerToken === api.ownerToken());
    this.fetching = true;
    if (quiet !== true) this.setData({ loading: true });
    try {
      const pending = this.unconfirmed();
      if (pending) {
        const result = await this.request(
          '/api/orders/' + encodeURIComponent(this.id) + '/resolve',
          'POST',
          pending
        );
        if (!valid()) return;
        if (
          !result ||
          typeof result.applied !== 'boolean' ||
          !result.order ||
          result.order.id !== this.id
        ) {
          throw new Error('未取得匹配的操作结果，请重新核对');
        }
        this.showOrder(result.order, result.serverTime);
        if (!this.unconfirmed() || this.unconfirmed().key !== pending.key) return;
        wx.removeStorageSync(this.pendingKey);
        const name = pending.action === 'refund' ? '退款登记' : '缺货减免';
        const note = result.applied
          ? '上次' + name + '已生效，请勿重复操作。'
          : '上次' + name + '未生效，旧请求已关闭。请核对后重新登记。';
        this.setData({ pending: false, resultNote: note });
      } else {
        const result = await this.request('/api/orders/' + encodeURIComponent(this.id));
        if (!valid()) return;
        this.showOrder(result.order, result.serverTime);
        if (api.wechat && !this.owner && !this.data.subscribing)
          this.setData({ subscription: result.subscription || null });
      }
    } catch (e) {
      if (revision !== this.revision || this.disposed) return;
      if (e.status === 401 || e.code === 'CUSTOMER_EXPIRED' || (this.owner && !api.ownerToken())) {
        if (this.owner) return this.ownerExpired();
        this.setData({ order: null, error: '登录已失效，请返回后重新登录' });
      } else if (valid())
        this.setData({ ...(e.status === 404 ? { order: null } : {}), error: api.message(e) });
    } finally {
      if (revision === this.revision) {
        this.fetching = false;
        this.setData({ loading: false });
      }
    }
  },
  async run(action, data = {}, version = this.data.order && this.data.order.version) {
    if (this.data.offline) return api.error(new Error('网络已断开，请联网后核对订单'));
    if (this.data.busy || !this.data.order || this.disposed || this.hidden) return;
    if (this.unconfirmed()) return this.load();
    if (version !== this.data.order.version)
      return api.error(new Error('订单已更新，请核对后重新操作'));
    const token = api.ownerToken();
    watch.invalidate(this);
    const track = this.owner && ['refund', 'missing'].includes(action);
    const body = { ...data, version };
    this.revision = (this.revision || 0) + 1;
    this.fetching = false;
    this.setData({ busy: true, loading: false, resultNote: '' });
    let refresh = false;
    try {
      if (track) {
        body.key = api.key(action);
        wx.setStorageSync(this.pendingKey, { key: body.key, action });
      }
      const order = await this.request(
        '/api/orders/' + encodeURIComponent(this.id) + '/' + action,
        'POST',
        body
      );
      if (this.disposed || this.hidden || (this.owner && api.ownerToken() !== token)) return;
      if (!order || order.id !== this.id || !Number.isInteger(order.version)) {
        throw new Error('操作结果未确认，请刷新订单');
      }
      this.showOrder(order);
      if (track && this.unconfirmed() && this.unconfirmed().key === body.key)
        wx.removeStorageSync(this.pendingKey);
      wx.showToast({ title: '操作成功' });
      refresh = action === 'modify' || action === 'reschedule';
    } catch (e) {
      if (this.disposed) return;
      if (track && api.rejected(e) && this.unconfirmed() && this.unconfirmed().key === body.key) {
        wx.removeStorageSync(this.pendingKey);
      }
      if (this.owner && !api.ownerToken()) return this.ownerExpired();
      if (e.status === 401) this.setData({ order: null, count: 0 });
      if (!this.unconfirmed()) api.error(e);
      refresh = e.status === 409 || (!track && !api.rejected(e));
    } finally {
      if (!this.disposed) {
        this.setData({ busy: false, pending: !!this.unconfirmed() });
        if (refresh) await this.load(true);
      }
    }
  },
  action(e) {
    const action = e.currentTarget.dataset.action;
    const version = this.data.order.version;
    wx.showModal({
      title: '确认操作',
      content: '确认执行该操作？',
      success: (r) => {
        if (r.confirm) this.run(action, {}, version);
      },
    });
  },
  contact() {
    if (this.owner) return wx.makePhoneCall({ phoneNumber: this.data.order.address.phone });
    api
      .request('/api/catalog')
      .then((c) => {
        if (c.settings.phone) wx.makePhoneCall({ phoneNumber: c.settings.phone });
        else api.error(new Error('门店尚未配置电话'));
      })
      .catch(api.error);
  },
  deliver() {
    const version = this.data.order.version;
    wx.showModal({
      title: '确认当面送达',
      content: '送达与收款分别记录。确认后请核实款项并登记收款。',
      success: (r) => {
        if (r.confirm) this.run('deliver', {}, version);
      },
    });
  },
  collect() {
    dialogs.collect(this.data.order, this.run.bind(this));
  },
  refund() {
    if (!this.unconfirmed()) dialogs.refund(this.data.order, this.run.bind(this));
  },
  missing(e) {
    if (!this.unconfirmed())
      dialogs.missing(this.data.order, this.run.bind(this), e.currentTarget.dataset.id);
  },
  replace(e) {
    return dialogs.replace(
      this.data.order,
      this.run.bind(this),
      e.currentTarget.dataset.id,
      () => !this.hidden && !this.disposed
    );
  },
  modify() {
    return dialogs.modify(
      this.data.order,
      this.run.bind(this),
      () => !this.hidden && !this.disposed
    );
  },
  reschedule() {
    return dialogs.reschedule(
      this.data.order,
      this.run.bind(this),
      () => !this.hidden && !this.disposed
    );
  },
  aftersale() {
    dialogs.aftersale(this.data.order, this.run.bind(this));
  },
  failDelivery() {
    const version = this.data.order.version;
    dialogs.prompt('记录未能交付', '顾客不在、拒收或其他原因', (reason) =>
      this.run('fail_delivery', { reason }, version)
    );
  },
  endRedelivery() {
    const version = this.data.order.version;
    dialogs.prompt('终止本次改约', '填写终止原因，退回后仍需核对可售数量', (reason) =>
      this.run('cancel_redelivery', { reason }, version)
    );
  },
  returnGoods() {
    const order = this.data.order;
    dialogs.returnQuantities(order, (quantities) =>
      this.run('return_goods', { confirmed: true, quantities }, order.version)
    );
  },
  async viewPhotos(e) {
    const a = this.data.order.aftersales.find((a) => a.id === e.currentTarget.dataset.id);
    if (!a || !a.photos.length) return;
    if (this.previewing) return;
    const token = api.ownerToken();
    const valid = () =>
      !this.disposed && !this.hidden && (!this.owner || (token && api.ownerToken() === token));
    const urls = [];
    this.previewing = true;
    wx.showLoading({ title: '加载照片' });
    try {
      for (const id of a.photos) {
        urls.push(await api.photoPath(id, this.owner));
        if (!valid()) {
          if (this.owner && !this.disposed && token !== api.ownerToken()) this.ownerExpired();
          return;
        }
      }
      clearPreviews(this.previews);
      this.previews = urls.slice();
      wx.previewImage({ urls });
    } catch (e) {
      if (this.owner && !this.disposed && token !== api.ownerToken()) this.ownerExpired();
      else if (valid()) api.error(e);
    } finally {
      if (!this.previews || this.previews[0] !== urls[0]) clearPreviews(urls);
      this.previewing = false;
      wx.hideLoading();
    }
  },
  resolve(e) {
    const version = this.data.order.version;
    dialogs.prompt('售后处理结果', '记录处理说明；线下退款完成后另点登记按钮', (note) =>
      this.run('resolve_aftersale', { requestId: e.currentTarget.dataset.id, note }, version)
    );
  },
  deny() {
    const version = this.data.order.version;
    dialogs.prompt('取消处理说明', '先联系顾客，再记录不同意原因', (reason) =>
      this.run('deny_cancel', { reason }, version)
    );
  },
});
