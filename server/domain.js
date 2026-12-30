const subscription = require('./modules/subscription');
const { Duty } = require('./modules/duty');
const { BusinessError, fail } = require('./errors');
const { DEFAULT, settingsView, ready, updateSettings } = require('./modules/settings');
const {
  reservationSlots,
  availableSlots,
  availability,
  immediateLoad,
} = require('./modules/delivery');
const { saveProduct } = require('./modules/inventory');
const { resolveSubmission, resolveOperation } = require('./modules/idempotency');
const { audit, owner, order, sweep, create, act } = require('./modules/orders');
const { publicOrder, list, tasks, history } = require('./modules/views');

// 唯一的业务事务入口。所有模块共享同一份状态和同一个服务端时间。
class Store {
  constructor(repository, clock = Date.now) {
    this.repo = repository;
    this.duty = new Duty();
    this.clock = clock;
  }
  tx(fn) {
    return this.repo.run((state) => {
      const now = this.clock();
      state.dutyCount = this.duty.count(now);
      sweep(state, now);
      return fn(state, now);
    });
  }
  sweep() {
    // 空闲时只查一次索引。有到期订单时在写事务内重新读取，处理并发接单或取消。
    if (this.repo.hasDue(this.clock())) this.tx(() => null);
  }
  catalog() {
    return this.tx((s, now) => ({
      settings: settingsView(s),
      ...availability(s, now),
      products: s.products.filter((p) => p.active),
      serverTime: now,
      development: true,
      slots: availableSlots(s, now),
    }));
  }
  settings(actor, patch) {
    owner(actor);
    const { settings, changed } = this.tx((s, now) => {
      const previous = !!s.settings.requireDuty;
      const settings = updateSettings(s, patch);
      audit(s, actor.id, 'settings_updated', 'store', now);
      return { settings, changed: previous !== settings.requireDuty };
    });
    if (changed) this.duty.clear();
    return settings;
  }
  product(actor, input) {
    owner(actor);
    return this.tx((s, now) => {
      const result = saveProduct(s, input);
      audit(s, actor.id, 'product_saved', result.id, now);
      return result;
    });
  }
  resolveSubmission(actor, key) {
    return this.tx((s, now) => {
      const found = resolveSubmission(s, actor, key);
      return { order: found ? publicOrder(s, found) : null, serverTime: now };
    });
  }
  resolveOperation(actor, id, action, key) {
    owner(actor);
    return this.tx((s, now) => {
      const o = order(s, actor, id);
      if (o.paymentMode !== 'cod') fail('旧版演示订单仅供查看', 409);
      const applied = resolveOperation(s, o, action, key);
      return { applied, order: publicOrder(s, o), serverTime: now };
    });
  }
  create(actor, body) {
    return this.tx((s, now) => publicOrder(s, create(s, actor, body, now)));
  }
  list(actor) {
    return this.tx((s) => list(s, actor));
  }
  detail(actor, id, template) {
    return this.tx((s, now) => {
      const o = order(s, actor, id);
      const trial = actor.role === 'customer' && subscription.preview(s, o, template);
      return {
        serverTime: now,
        order: publicOrder(s, o),
        ...(trial ? { subscription: trial } : {}),
      };
    });
  }
  subscribe(actor, id, template, input, recipient) {
    if (actor.role !== 'customer') fail('请使用下单顾客身份操作', 403);
    return this.tx((s, now) => {
      const o = order(s, actor, id);
      const trial = typeof template === 'string';
      if (subscription.record(s, o, template, input, now, recipient)) {
        audit(s, actor.id, trial ? 'delivery_trial_opt_in' : 'delivery_opt_in', id, now);
      }
      return { recorded: true, trial };
    });
  }
  action(actor, id, action, body = {}) {
    return this.tx((s, now) => publicOrder(s, act(s, actor, id, action, body, now)));
  }
  confirmDuty(actor, ticket) {
    owner(actor);
    return this.duty.confirm(actor, ticket, this.clock());
  }
  progress(actor, ids) {
    if (actor.role !== 'customer') fail('请使用顾客身份查看进度', 403);
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 20 ||
      ids.some((id) => typeof id !== 'string' || !id || id.length > 100)
    )
      fail('订单编号不正确');
    return this.tx((s, now) => {
      const orders = [];
      for (const id of new Set(ids)) {
        const o = s.order(id);
        if (!o || o.userId !== actor.id || o.paymentMode !== 'cod') continue;
        orders.push({
          id,
          status: o.status,
          version: o.version || 0,
          deliveredAt: o.deliveredAt,
          closeReason: o.closeReason,
        });
      }
      return { orders, serverTime: now };
    });
  }
  tasks(actor) {
    owner(actor);
    return this.duty.offer(actor, this.tx(tasks));
  }
  workbench(actor) {
    owner(actor);
    const result = this.tx((s, now) => ({
      settings: settingsView(s),
      products: s.products,
      tasks: tasks(s, now),
    }));
    this.duty.offer(actor, result.tasks);
    return result;
  }
  history(actor, options) {
    return this.tx((s, now) => history(s, actor, now, options));
  }
  admin(actor) {
    owner(actor);
    return this.tx((s, now) => ({
      settings: settingsView(s),
      ready: ready(s),
      products: s.products,
      orders: list(s, actor),
      refunds: s.refunds,
      audit: s.recentAudit(),
      immediateLoad: immediateLoad(s, now),
      serverTime: now,
    }));
  }
}
module.exports = { Store, BusinessError, DEFAULT, reservationSlots };
