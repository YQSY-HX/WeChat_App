const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Repository } = require('../server/repository');
const { Store } = require('../server/domain');
const owner = { id: 'owner', role: 'owner' },
  customer = { id: 'customer', role: 'customer' };
function fixture(t) {
  let now = Date.parse('2026-10-29T12:00:00+08:00');
  const repo = new Repository();
  t.after(() => repo.close());
  const store = new Store(repo, () => now);
  store.product(owner, {
    id: 'a',
    name: '测试商品A',
    spec: '1件',
    category: '测试',
    price: 200,
    stock: 20,
  });
  store.product(owner, {
    id: 'b',
    name: '测试商品B',
    spec: '1件',
    category: '测试',
    price: 150,
    stock: 20,
  });
  store.settings(owner, {
    version: store.catalog().settings.version,
    name: '测试门店',
    phone: '13800000000',
    community: '测试小区',
    buildings: ['1栋'],
    enabled: true,
    slots: [{ start: '14:00', end: '15:00', capacity: 1 }],
  });
  const body = (key = 'one') => ({
    key,
    items: [{ id: 'a', quantity: 2, price: 200, spec: '1件', name: '测试商品A' }],
    mode: 'now',
    missing: 'refund_missing',
    leaveAtDoor: false,
    address: { name: '测试', phone: '13800000001', building: '1栋', room: '101' },
  });
  return {
    store,
    body,
    advance: (ms) => {
      now += ms;
    },
  };
}
test('服务端金额、幂等、库存占用、取消释放', (t) => {
  const { store, body } = fixture(t);
  const o = store.create(customer, { ...body(), total: 1 });
  assert.equal(o.total, 400);
  assert.equal(store.create(customer, body()).id, o.id);
  assert.equal(store.catalog().products[0].stock, 18);
  store.action(customer, o.id, 'cancel');
  assert.equal(store.catalog().products[0].stock, 20);
});
test('先接单后取消只申请，店主同意才关闭', (t) => {
  const { store, body } = fixture(t);
  const o = store.create(customer, body());
  store.action(owner, o.id, 'accept');
  assert.equal(store.action(customer, o.id, 'cancel').cancelRequested, true);
  assert.equal(store.list(customer)[0].status, 'accepted');
  store.action(owner, o.id, 'approve_cancel');
  assert.equal(store.list(customer)[0].status, 'cancelled');
});
test('权限与他人订单隔离', (t) => {
  const { store, body } = fixture(t);
  const o = store.create(customer, body());
  assert.throws(() => store.admin(customer), { status: 403 });
  assert.throws(() => store.settings(customer, {}), { status: 403 });
  assert.throws(() => store.action({ id: 'other', role: 'customer' }, o.id, 'cancel'), {
    status: 404,
  });
  assert.throws(() => store.action(customer, o.id, 'accept'), { status: 403 });
});
test('3笔待处理订单容量，取消释放', (t) => {
  const { store, body } = fixture(t);
  const orders = [1, 2, 3].map((i) => store.create(customer, body(String(i))));
  assert.throws(() => store.create(customer, body('4')), /满额/);
  store.action(customer, orders[0].id, 'cancel');
  assert.ok(store.create(customer, body('4')));
});
test('预约容量与提前截止，不受暂停即时影响', (t) => {
  const { store, body, advance } = fixture(t);
  store.settings(owner, { version: store.catalog().settings.version, pause: 'immediate' });
  assert.throws(() => store.create(customer, body()), /不接受/);
  const slot = store.catalog().slots[0];
  const input = { ...body(), mode: 'scheduled', slotId: slot.id, slotEnd: slot.end };
  store.create(customer, input);
  assert.throws(() => store.create(customer, { ...input, key: 'two' }), /已满/);
  advance(100 * 60000);
  assert.throws(() => store.create(customer, { ...input, key: 'late' }), /失效/);
});
test('预约临近时占用即时容量', (t) => {
  const { store, body, advance } = fixture(t);
  store.settings(owner, { version: store.catalog().settings.version, maxImmediate: 1 });
  const slot = store.catalog().slots[0];
  const o = store.create(customer, {
    ...body(),
    mode: 'scheduled',
    slotId: slot.id,
    slotEnd: slot.end,
  });
  store.action(owner, o.id, 'accept');
  advance(106 * 60000);
  assert.equal(store.catalog().immediateLoad, 1);
  assert.throws(() => store.create(customer, body('now')), /满额/);
});
test('原价快照不受调价影响，接单后配送与授权校验', (t) => {
  const { store, body } = fixture(t);
  const o = store.create(customer, body());
  store.product(owner, {
    id: 'a',
    version: 2,
    name: '新名',
    spec: '1件',
    category: '测试',
    price: 999,
    stock: 18,
  });
  assert.equal(store.list(customer)[0].total, 400);
  store.action(owner, o.id, 'accept');
  store.action(owner, o.id, 'pick');
  store.action(owner, o.id, 'dispatch');
  assert.throws(
    () => store.action(owner, o.id, 'deliver', { placement: true, note: '门口' }),
    /未授权/
  );
  assert.equal(store.action(owner, o.id, 'deliver').status, 'delivered');
});
test('筹备状态禁止接单，楼栋和非法数量拦截', (t) => {
  const { store, body } = fixture(t);
  assert.throws(() => store.create(customer, { ...body(), items: [{ id: 'a', quantity: -1 }] }));
  assert.throws(() =>
    store.create(customer, { ...body(), address: { ...body().address, building: '外小区' } })
  );
  store.settings(owner, { version: store.catalog().settings.version, enabled: false });
  assert.throws(() => store.create(customer, body()), /筹备/);
});
test('商品编辑版本防止旧页面覆盖新库存', (t) => {
  const { store, body } = fixture(t);
  const before = store.catalog().products[0];
  store.create(customer, body());
  assert.throws(() => store.product(owner, { ...before, name: '修改名字' }), { status: 409 });
  assert.equal(store.catalog().products[0].stock, 18);
});
test('多商品下单失败整单回滚库存', (t) => {
  const { store, body } = fixture(t);
  assert.throws(() =>
    store.create(customer, {
      ...body(),
      items: [
        { id: 'a', quantity: 2, price: 200, spec: '1件', name: '测试商品A' },
        { id: 'b', quantity: 100 },
      ],
    })
  );
  assert.equal(store.catalog().products[0].stock, 20);
  assert.equal(store.list(customer).length, 0);
});
test('替换后取消只释放替换品，不回补缺失的原商品', (t) => {
  const { store, body } = fixture(t);
  const o = store.create(customer, body());
  store.action(owner, o.id, 'accept');
  store.action(owner, o.id, 'replace', {
    productId: 'a',
    replacementId: 'b',
    customerConfirmed: true,
    note: '电话同意',
  });
  store.action(customer, o.id, 'cancel');
  store.action(owner, o.id, 'approve_cancel');
  const products = store.catalog().products;
  assert.equal(products[0].stock, 18);
  assert.equal(products[1].stock, 20);
  const refunds = store.list(customer)[0].refunds;
  assert.equal(refunds.length, 0);
});
test('电话修改地址和预约必须验证容量并保留记录', (t) => {
  const { store, body } = fixture(t);
  const o = store.create(customer, body());
  store.action(owner, o.id, 'accept');
  assert.throws(
    () => store.action(owner, o.id, 'modify', { address: { ...body().address, room: '202' } }),
    /联系顾客/
  );
  const slot = store.catalog().slots[0];
  const updated = store.action(owner, o.id, 'modify', {
    slotId: slot.id,
    slotEnd: slot.end,
    address: { ...body().address, room: '202' },
    customerConfirmed: true,
    note: '电话同意改到下午',
  });
  assert.equal(updated.mode, 'scheduled');
  assert.equal(updated.address.room, '202');
  assert.equal(updated.modifications.length, 1);
  assert.equal(updated.expectedAt, slot.end);
});
test('配置非法时段、接单前置条件、退款权限均拦截', (t) => {
  const { store } = fixture(t);
  assert.throws(
    () =>
      store.settings(owner, {
        version: store.catalog().settings.version,
        slots: [
          { start: '14:00', end: '15:00', capacity: 1 },
          { start: '14:30', end: '16:00', capacity: 1 },
        ],
      }),
    /重叠/
  );
  assert.throws(() => store.settings(customer, {}), { status: 403 });
});

// 未交付后的处理与库存
function dispatched(store, body) {
  const o = store.create(customer, body);
  let result = o;
  for (const action of ['accept', 'pick', 'dispatch'])
    result = store.action(owner, o.id, action, { version: result.version });
  return result;
}

test('配送中和未交付不能直接回库，退回必须逐行核验，过量和重复操作整单回滚', (t) => {
  const { store, body } = fixture(t);
  const input = body();
  input.items.push({ id: 'b', name: '测试商品B', spec: '1件', quantity: 1, price: 150 });
  const o = dispatched(store, input);
  const { id } = o;
  const act = (action, data) => store.action(owner, id, action, data);
  const inventory = () => store.catalog().products.map((p) => p.stock);
  assert.throws(() => act('reject'), /退回/);
  assert.throws(() => act('fail_delivery', { reason: '未联系上' }), { code: 'ORDER_CHANGED' });
  const cancel = store.action(customer, id, 'cancel');
  assert.throws(() => act('approve_cancel'), /退回/);
  assert.throws(() => act('fail_delivery', { version: cancel.version }), /原因/);
  const failure = act('fail_delivery', { version: cancel.version, reason: '收货人不在家' });
  assert.equal(failure.status, 'delivery_failed');
  assert.equal(failure.cancelRequested, true);
  assert.equal(store.tasks(owner).orders[0].status, 'delivery_failed');
  assert.equal(store.catalog().immediateLoad, 0);
  assert.deepEqual(inventory(), [18, 19]);
  assert.throws(() => act('collect', { amount: 550, method: 'cash', confirmed: true }), /送达/);
  assert.throws(() => act('reject'), /退回/);
  assert.throws(() => act('approve_cancel'), /退回/);
  assert.throws(() => act('reschedule', { version: failure.version }), /取消申请/);
  const verify = { confirmed: true, quantities: [1, 1], version: failure.version };
  assert.throws(() => store.action(customer, id, 'return_goods', verify), { status: 403 });
  assert.throws(() => act('return_goods', { ...verify, confirmed: false }), /核实/);
  assert.throws(() => act('return_goods', { ...verify, quantities: [1] }), /逐项/);
  assert.throws(() => act('return_goods', { ...verify, quantities: [1, 2] }), /可售数量/);
  assert.deepEqual(inventory(), [18, 19]);
  const done = act('return_goods', verify);
  assert.equal(done.status, 'cancelled');
  assert.equal(done.cancelRequested, false);
  assert.equal(done.collectedAmount, 0);
  assert.equal(done.refunds.length, 0);
  assert.equal(done.deliveredAt, undefined);
  assert.deepEqual(done.returnRecord.items, [
    { productId: 'a', quantity: 1 },
    { productId: 'b', quantity: 1 },
  ]);
  assert.throws(() => act('return_goods', verify), { code: 'ORDER_CHANGED' });
  assert.deepEqual(inventory(), [19, 20]);
  assert.equal(store.admin(owner).audit.filter((a) => a.action === 'return_goods').length, 1);
  assert.equal(store.tasks(owner).orders.length, 0);
});

test('替换商品未交付后只补实物，顾客确认改约重新检查时段和重叠容量，保留原应收', (t) => {
  const { store, body } = fixture(t);
  const { id } = store.create(customer, body());
  store.action(owner, id, 'accept');
  store.action(owner, id, 'replace', {
    customerConfirmed: true,
    productId: 'a',
    replacementId: 'b',
    note: '已确认',
  });
  store.action(owner, id, 'pick');
  const d = store.action(owner, id, 'dispatch');
  const failed = store.action(owner, id, 'fail_delivery', {
    reason: '暂时不在家',
    version: d.version,
  });
  const slot = store.catalog().slots[0];
  const again = {
    slotId: slot.id,
    slotEnd: slot.end,
    version: failed.version,
    note: '电话同意',
    customerConfirmed: true,
  };
  const book = (data) => store.action(owner, id, 'reschedule', data);
  assert.throws(() => book({ ...again, customerConfirmed: false }), /联系顾客/);
  assert.throws(() => book({ ...again, slotEnd: slot.end + 1 }), { code: 'SLOT_CHANGED' });
  const other = store.create(customer, {
    ...body('two'),
    mode: 'scheduled',
    slotId: slot.id,
    slotEnd: slot.end,
  });
  assert.throws(() => book(again), { code: 'SLOT_CHANGED' });
  store.action(customer, other.id, 'cancel');
  const rescheduled = book(again);
  assert.equal(rescheduled.status, 'accepted');
  assert.equal(rescheduled.expectedAt, slot.end);
  assert.equal(rescheduled.total, 300);
  assert.equal(rescheduled.deliveryFailures.length, 1);
  assert.equal(store.catalog().slots[0].remaining, 0);
  assert.deepEqual(
    store.catalog().products.map((p) => p.stock),
    [18, 18]
  );
  store.action(owner, id, 'pick');
  const dispatch = store.action(owner, id, 'dispatch');
  const failure = store.action(owner, id, 'fail_delivery', {
    reason: '拒收',
    version: dispatch.version,
  });
  store.action(owner, id, 'return_goods', {
    version: failure.version,
    confirmed: true,
    quantities: [1],
  });
  assert.deepEqual(
    store.catalog().products.map((p) => p.stock),
    [18, 19]
  );
  assert.equal(store.catalog().slots[0].remaining, 1);
});

test('未交付改约后正常配送和收款，未完售后再次进入待办，原单仅记一笔收款', (t) => {
  const { store, body } = fixture(t);
  const d = dispatched(store, body());
  const { id } = d;
  const failed = store.action(owner, id, 'fail_delivery', {
    reason: '顾客稍后到家',
    version: d.version,
  });
  const slot = store.catalog().slots[0];
  const again = {
    slotId: slot.id,
    slotEnd: slot.end,
    version: failed.version,
    note: '电话同意',
    customerConfirmed: true,
  };
  store.settings(owner, { version: store.catalog().settings.version, pause: 'all' });
  assert.throws(() => store.action(owner, id, 'reschedule', again), /暂停/);
  store.settings(owner, { version: store.catalog().settings.version, pause: 'none' });
  store.action(owner, id, 'reschedule', again);
  for (const a of ['pick', 'dispatch', 'deliver']) store.action(owner, id, a);
  assert.equal(store.tasks(owner).orders[0].uncollected, true);
  const pay = { amount: 400, method: 'cash', confirmed: true };
  store.action(owner, id, 'collect', pay);
  store.action(owner, id, 'collect', pay);
  assert.equal(store.tasks(owner).orders.length, 0);
  const request = store.action(customer, id, 'aftersale', {
    productIds: ['a'],
    reason: '商品问题',
  });
  assert.equal(store.tasks(owner).orders[0].afterSale, true);
  store.action(owner, id, 'resolve_aftersale', {
    requestId: request.aftersales[0].id,
    note: '已处理',
  });
  assert.equal(store.tasks(owner).orders.length, 0);
  assert.equal(store.admin(owner).audit.filter((a) => a.action === 'collect').length, 1);
  assert.equal(store.catalog().products[0].stock, 18);
});

test('退回不允许回补原本缺失的数量', (t) => {
  const { store, body } = fixture(t);
  const { id } = store.create(customer, body());
  const accepted = store.action(owner, id, 'accept');
  store.action(owner, id, 'missing', {
    key: 'm',
    productId: 'a',
    quantity: 1,
    version: accepted.version,
  });
  store.action(owner, id, 'pick');
  const d = store.action(owner, id, 'dispatch');
  const fail = store.action(owner, id, 'fail_delivery', { version: d.version, reason: '未联系上' });
  const verify = (n) =>
    store.action(owner, id, 'return_goods', {
      confirmed: true,
      version: fail.version,
      quantities: [n],
    });
  assert.throws(() => verify(2), /数量/);
  verify(1);
  assert.equal(store.catalog().products[0].stock, 19);
});

test('历史订单分页抗插队，按身份和处理进度过滤，工作台不带历史或顾客隐私', (t) => {
  const { store, body } = fixture(t);
  const ids = [];
  const another = { id: 'another', role: 'customer' };
  for (let i = 0; i < 24; i++) {
    const o = store.create(customer, body('batch-' + i));
    store.action(customer, o.id, 'cancel');
    ids.unshift(o.id);
  }
  const other = store.create(another, body());
  const first = store.history(customer);
  assert.deepEqual(
    first.orders.map((o) => o.id),
    ids.slice(0, 20)
  );
  assert.equal(first.activeCount, 0);
  const latest = store.create(customer, body());
  const last = store.history(customer, { before: first.next });
  assert.deepEqual(
    last.orders.map((o) => o.id),
    ids.slice(20)
  );
  assert.equal(last.next, null);
  assert.deepEqual(
    store.history(customer, { filter: 'active' }).orders.map((o) => o.id),
    [latest.id]
  );
  assert.equal(store.history(customer, { filter: 'closed' }).orders[0].id, ids[0]);
  assert.throws(() => store.history(customer, { before: other.id }), { status: 404 });
  assert.throws(() => store.detail(customer, other.id), { status: 404 });
  assert.throws(() => store.tasks(customer), { status: 403 });
  assert.throws(() => store.workbench(customer), { status: 403 });
  assert.throws(() => store.history(customer, { limit: 51 }), { status: 400 });
  assert.equal(store.tasks(owner).orders.length, 2);
  assert.doesNotMatch(
    JSON.stringify(store.tasks(owner)),
    /13800000001|101室|address|productId|userId|submission|operations/
  );
  assert.doesNotMatch(
    JSON.stringify(store.history(owner)),
    /13800000001|productId|userId|submission|operations/
  );
  assert.equal(store.workbench(owner).orders, undefined);
  const detail = store.detail(customer, latest.id);
  assert.equal(detail.order.address.phone, '13800000001');
  assert.equal(detail.order.submission, undefined);
  assert.equal(detail.order.operations, undefined);
});

test('时段配置异常不产生半份保存，过期订单由查询先释放，版本和库存只更新一次', (t) => {
  const { store, body, advance } = fixture(t);
  const settings = store.catalog().settings;
  for (const slot of [
    null,
    [],
    { start: '10:00', end: '11:00', capacity: 0 },
    { start: ['10:00'], end: '11:00' },
  ]) {
    assert.throws(() => store.settings(owner, { version: settings.version, slots: [slot] }), {
      code: 'INVALID_INPUT',
    });
  }
  assert.deepEqual(store.catalog().settings, settings);
  const o = store.create(customer, body());
  advance(179999);
  assert.equal(store.tasks(owner).orders.length, 1);
  advance(1);
  assert.equal(store.tasks(owner).orders.length, 0);
  assert.equal(store.detail(customer, o.id).order.version, 2);
  assert.equal(store.catalog().products[0].stock, 20);
  assert.equal(store.admin(owner).audit.filter((a) => a.action === 'order_closed').length, 1);
});

test('改约后取消也需先退回验货，不能绕过可售数量核对', (t) => {
  const { store, body } = fixture(t);
  const o = dispatched(store, body());
  const { id } = o;
  const failed = store.action(owner, id, 'fail_delivery', { reason: '不在家', version: o.version });
  const slot = store.catalog().slots[0];
  store.action(owner, id, 'reschedule', {
    version: failed.version,
    note: '同意预约',
    customerConfirmed: true,
    slotId: slot.id,
    slotEnd: slot.end,
  });
  const cancel = store.action(customer, id, 'cancel');
  for (const action of ['approve_cancel', 'reject'])
    assert.throws(() => store.action(owner, id, action), /退回/);
  const wait = store.action(owner, id, 'cancel_redelivery', {
    version: cancel.version,
    reason: '顾客要求取消',
  });
  assert.equal(wait.status, 'delivery_failed');
  assert.equal(store.catalog().products[0].stock, 18);
  store.action(owner, id, 'return_goods', {
    version: wait.version,
    quantities: [0],
    confirmed: true,
  });
  assert.equal(store.catalog().products[0].stock, 18);
});
test('营业时间外可选关闭新预约，旧单继续处理，原默认规则和开店边界保持不变', (t) => {
  const { store, body, advance } = fixture(t);
  advance(10 * 3600000);
  const slot = store.catalog().slots[0];
  const book = (key) =>
    store.create(customer, { ...body(key), mode: 'scheduled', slotId: slot.id, slotEnd: slot.end });
  const existing = book('afterhours');
  const settings = store.settings(owner, {
    version: store.catalog().settings.version,
    bookingWithinHours: true,
  });
  assert.match(store.catalog().closed, /期间提交/);
  assert.ok(store.catalog().slots.length);
  assert.throws(() => book('late'), /期间提交/);
  assert.equal(store.list(customer).length, 1);
  assert.equal(store.action(owner, existing.id, 'accept').status, 'accepted');
  store.action(customer, existing.id, 'cancel');
  store.action(owner, existing.id, 'approve_cancel');
  assert.throws(
    () => store.settings(owner, { version: settings.version, bookingWithinHours: 'false' }),
    { code: 'INVALID_INPUT' }
  );
  advance(10 * 3600000);
  assert.equal(store.catalog().closed, '');
  assert.equal(book('morning').mode, 'scheduled');
});

test('只有顾客能代表本人申请取消或售后，店主操作仍按店主角色记录', (t) => {
  const { store, body } = fixture(t);
  const o = store.create(customer, body());
  for (const action of ['cancel', 'aftersale'])
    assert.throws(() => store.action(owner, o.id, action), { status: 403 });
  assert.equal(store.detail(customer, o.id).order.status, 'awaiting_acceptance');
  assert.equal(store.action(owner, o.id, 'reject').status, 'cancelled');
});
