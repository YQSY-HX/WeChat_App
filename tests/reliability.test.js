const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Repository } = require('../server/repository');
const { Store } = require('../server/domain');
const { decorate } = require('../miniprogram/utils/api');

const owner = { id: 'shop-1', role: 'owner' };
const other = { id: 'shop-2', role: 'owner' };
const customer = { id: 'user', role: 'customer' };
const slot = { start: '14:00', end: '15:00', capacity: 1 };

function setup(t) {
  const repo = new Repository();
  t.after(() => repo.close());
  let clock = Date.parse('2026-10-29T12:00:00+08:00');
  const store = new Store(repo, () => clock);
  const product = store.product(owner, {
    id: 'p',
    name: '纸巾',
    spec: '1包',
    category: '日用',
    price: 200,
    stock: 10,
  });
  const settings = store.settings(owner, {
    version: 0,
    name: '测试门店',
    phone: '13800000000',
    community: '测试',
    buildings: ['1栋'],
    enabled: true,
    slots: [slot],
  });
  const body = {
    key: 'first',
    mode: 'now',
    missing: 'refund_missing',
    leaveAtDoor: false,
    items: [{ id: 'p', quantity: 2, price: 200, name: '纸巾', spec: '1包' }],
    address: { name: '测试', phone: '13800000001', building: '1栋', room: '201' },
  };
  const create = (patch = {}) => store.create(customer, { ...body, ...patch });
  const act = (o, action, data = {}) =>
    store.action(owner, o.id, action, { version: o.version, ...data });
  return {
    store,
    settings,
    product,
    body,
    create,
    act,
    advance(ms) {
      clock += ms;
    },
  };
}

test('调价、换规格、漏报报价均不占用库存或名额，单纯库存波动不要求重报', (t) => {
  const { store, product, body, create } = setup(t);
  const edited = store.product(owner, { ...product, price: 350, spec: '3包' });
  assert.throws(() => create(), { status: 409, code: 'QUOTE_CHANGED' });
  assert.throws(() => create({ items: [{ id: 'p', quantity: 2 }] }));
  assert.equal(store.catalog().immediateLoad, 0);
  assert.equal(store.catalog().products[0].stock, 10);
  store.product(owner, { ...edited, stock: 7 });
  const items = [{ ...body.items[0], price: 350, spec: '3包' }];
  assert.equal(create({ items }).total, 700);
  assert.equal(store.catalog().products[0].stock, 5);
});

test('一次下单标识只表示原始内容，后续修改与下架不影响重试', (t) => {
  const { store, body, create, act } = setup(t);
  const order = create();
  act(order, 'modify', {
    address: { ...body.address, room: '202' },
    customerConfirmed: true,
    note: '电话确认',
  });
  store.product(owner, { ...store.catalog().products[0], active: false });
  assert.equal(create().id, order.id);
  assert.throws(() => create({ address: { ...body.address, room: '202' } }), { status: 409 });
  assert.throws(() => create({ items: [{ ...body.items[0], quantity: 1 }] }), { status: 409 });
  assert.equal(store.list(customer).length, 1);
});

test('核对未落单请求后，即使旧请求晚到也不能再占库存，其他顾客同名标识互不影响', (t) => {
  const { store, body, create } = setup(t);
  const another = { ...customer, id: 'other' };
  const otherOrder = store.create(another, body);
  assert.equal(store.resolveSubmission(customer, body.key).order, null);
  assert.throws(() => create(), { status: 409 });
  assert.equal(store.resolveSubmission(another, body.key).order.id, otherOrder.id);
  assert.equal(create({ key: 'second' }).total, 400);
  assert.equal(store.catalog().products[0].stock, 6);
});

test('售罄仍可暂停，两台设备冲突时旧配置不能恢复即时接单', (t) => {
  const { store, settings, product, create } = setup(t);
  store.product(owner, { ...product, stock: 2 });
  const o = create();
  const paused = store.settings(other, { version: settings.version, pause: 'immediate' });
  assert.throws(() => store.settings(owner, { ...settings, etaMinutes: 15 }), { status: 409 });
  assert.throws(() => store.settings(owner, { pause: 'none' }), { status: 409 });
  assert.throws(() => store.settings(owner, { version: paused.version, pause: 'none' }), /库存/);
  store.action(customer, o.id, 'cancel');
  assert.throws(() => create({ key: 'two' }), /不接受即时/);
  const selected = store.catalog().slots[0];
  assert.equal(
    create({ key: 'book', mode: 'scheduled', slotId: selected.id, slotEnd: selected.end }).mode,
    'scheduled'
  );
});

test('时段结束时间变更必须重选，移动时段仍计算与旧预约重叠的容量', (t) => {
  const { store, settings, create, act } = setup(t);
  const oldSlot = store.catalog().slots[0];
  const updated = store.settings(owner, {
    version: settings.version,
    slots: [{ ...slot, end: '15:15' }],
  });
  const scheduled = { mode: 'scheduled', slotId: oldSlot.id, slotEnd: oldSlot.end };
  assert.throws(() => create(scheduled), /时段/);
  const order = create({ ...scheduled, slotEnd: store.catalog().slots[0].end });
  act(order, 'accept');
  store.settings(owner, {
    version: updated.version,
    slots: [{ ...slot, start: '14:15', end: '15:15' }],
  });
  const next = store.catalog().slots[0];
  assert.equal(next.remaining, 0);
  assert.throws(
    () => create({ key: 'second', mode: 'scheduled', slotId: next.id, slotEnd: next.end }),
    /已满/
  );
});

test('缺货同一标识只扣一次，两个设备用旧版本处理同一订单时拦截后一次', (t) => {
  const { store, create, act } = setup(t);
  const accepted = act(create(), 'accept');
  const once = { key: 'm1', productId: 'p', quantity: 1 };
  const first = act(accepted, 'missing', once);
  assert.equal(first.total, 200);
  assert.equal(act(accepted, 'missing', once).total, 200);
  assert.throws(() => act(accepted, 'missing', { ...once, key: 'm2' }), { status: 409 });
  assert.throws(() => act(first, 'missing', { ...once, quantity: 2 }), { status: 409 });
  assert.throws(() => act(first, 'missing', { productId: 'p', quantity: 1 }));
  assert.equal(store.admin(owner).audit.filter((a) => a.action === 'missing').length, 1);
  const cancel = store.action(customer, first.id, 'cancel');
  const closed = act(cancel, 'missing', { ...once, key: 'm2' });
  assert.equal(closed.status, 'cancelled');
  assert.equal(closed.cancelRequested, false);
});

test('重复退款只记一次，新的等额退款可以单独记账，取消和收款后待收归零', (t) => {
  const { store, create, act } = setup(t);
  const cancelled = decorate(store.action(customer, create().id, 'cancel'));
  assert.equal(cancelled.dueDisplay, '0.00');
  assert.equal(cancelled.originalDisplay, '4.00');
  let o = create({ key: 'two' });
  for (const command of ['accept', 'pick', 'dispatch', 'deliver']) o = act(o, command);
  assert.equal(decorate(o).dueDisplay, '4.00');
  const paid = act(o, 'collect', { method: 'cash', amount: 400, confirmed: true });
  assert.equal(decorate(paid).dueDisplay, '0.00');
  const refund = { key: 'r1', amount: 100, reason: '已退', confirmed: true };
  const first = act(paid, 'refund', refund);
  assert.equal(act(paid, 'refund', refund).refunds.length, 1);
  assert.throws(() => act(first, 'refund', { ...refund, reason: '别的原因' }), { status: 409 });
  assert.throws(() => act(paid, 'refund', { ...refund, key: 'r2' }), { status: 409 });
  const last = decorate(act(first, 'refund', { ...refund, key: 'r2' }));
  assert.equal(last.refundedDisplay, '2.00');
  assert.equal(last.netDisplay, '2.00');
  assert.equal(last.dueDisplay, '0.00');
  assert.throws(() => act(last, 'refund', { ...refund, key: 'r3', amount: 201 }), /超过/);
});

test('退款核对与迟到提交互斥，店主和顾客权限独立', (t) => {
  const { store, create, act } = setup(t);
  let o = create();
  for (const action of ['accept', 'pick', 'dispatch', 'deliver']) o = act(o, action);
  o = act(o, 'collect', { amount: 400, method: 'cash', confirmed: true });
  const refund = { key: 'r1', amount: 100, confirmed: true, reason: '退还现金' };
  assert.throws(() => store.resolveOperation(customer, o.id, 'refund', 'r1'), { status: 403 });
  assert.equal(store.resolveOperation(other, o.id, 'refund', 'r1').applied, false);
  assert.throws(() => act(o, 'refund', refund), { code: 'CLOSED' });
  assert.equal(store.admin(owner).refunds.length, 0);
  const paidBack = act(o, 'refund', { ...refund, key: 'r2' });
  assert.equal(store.resolveOperation(other, o.id, 'refund', 'r2').applied, true);
  assert.equal(store.admin(owner).refunds.length, 1);
  assert.equal(paidBack.operations, undefined);
  assert.equal(paidBack.submission, undefined);
});

test('一天之内两个无交集的预约时段分别计数，容量释放与下单一致', (t) => {
  const { store, create, settings } = setup(t);
  store.settings(owner, {
    version: settings.version,
    slots: [slot, { start: '15:00', end: '16:00', capacity: 1 }],
  });
  const [a, b] = store.catalog().slots;
  const scheduled = (s, key) => create({ key, mode: 'scheduled', slotId: s.id, slotEnd: s.end });
  const o = scheduled(a, 'one');
  assert.equal(store.catalog().slots[1].remaining, 1);
  scheduled(b, 'two');
  store.action(customer, o.id, 'cancel');
  assert.deepEqual(
    store
      .catalog()
      .slots.slice(0, 2)
      .map((s) => s.remaining),
    [1, 0]
  );
});

test('旧版设置和当面付款订单无版本号也能读取，第一次编辑才写入版本', (t) => {
  const { store, create } = setup(t);
  const { id } = create();
  store.repo.transaction({}, (s) => {
    delete s.settings.version;
    delete s.orders[0].submission;
    delete s.orders[0].version;
  });
  assert.equal(store.catalog().settings.version, 0);
  assert.equal(store.admin(owner).settings.version, 0);
  assert.equal(store.list(customer)[0].version, 0);
  assert.equal(
    store.repo.transaction({}, (s) => s.settings.version),
    undefined
  );
  assert.equal(store.settings(owner, { version: 0, pause: 'immediate' }).version, 1);
  assert.equal(store.action(owner, id, 'accept', { version: 0 }).version, 1);
});
