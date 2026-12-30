const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Repository } = require('../server/repository');
const { Store } = require('../server/domain');
const owner = { id: 'owner', role: 'owner' },
  customer = { id: 'customer', role: 'customer' };
function setup(t) {
  let now = Date.parse('2026-10-30T12:00:00+08:00');
  const repo = new Repository();
  t.after(() => repo.close());
  const store = new Store(repo, () => now);
  for (const [id, price] of [
    ['a', 200],
    ['b', 150],
  ])
    store.product(owner, { id, name: id, spec: '1件', category: '测试', price, stock: 10 });
  store.settings(owner, {
    version: 0,
    name: '测试',
    phone: '13800000000',
    community: '测试',
    buildings: ['1栋'],
    enabled: true,
  });
  const body = {
    key: 'cod',
    mode: 'now',
    items: [{ id: 'a', quantity: 2, price: 200, spec: '1件', name: 'a' }],
    address: { name: '测试', phone: '13800000001', building: '1栋', room: '101' },
    missing: 'refund_missing',
    leaveAtDoor: false,
  };
  const create = () => store.create(customer, body);
  const finish = (id) => {
    for (const action of ['accept', 'pick', 'dispatch', 'deliver']) store.action(owner, id, action);
  };
  return { store, repo, body, create, finish, advance: (ms) => (now += ms) };
}
test('提交即待接单，三分钟倒计时和十分钟预计从下单开始', (t) => {
  const { store, create } = setup(t);
  const o = create();
  assert.equal(o.status, 'awaiting_acceptance');
  assert.equal(o.paymentMode, 'cod');
  assert.equal(o.acceptDeadline - o.createdAt, 180000);
  assert.equal(o.expectedAt - o.createdAt, 600000);
  assert.equal(o.payDeadline, undefined);
  assert.equal(store.list(customer)[0].collectionStatus, 'uncollected');
});
test('超时或取消释放库存且不产生退款，重复清理不重复释放', (t) => {
  const { store, create, advance } = setup(t);
  create();
  advance(180000);
  assert.equal(store.list(customer)[0].status, 'cancelled');
  assert.equal(store.catalog().products[0].stock, 10);
  assert.equal(store.list(customer)[0].refunds.length, 0);
  assert.equal(store.catalog().products[0].stock, 10);
});
test('缺货减少应收，全部缺货取消，绝不回补不存在的商品', (t) => {
  const { store, create } = setup(t);
  const o = create();
  store.action(owner, o.id, 'accept');
  let updated = store.action(owner, o.id, 'missing', {
    key: 'first',
    version: 2,
    productId: 'a',
    quantity: 1,
  });
  assert.equal(updated.total, 200);
  assert.equal(updated.originalTotal, 400);
  assert.deepEqual(updated.refunds, []);
  updated = store.action(owner, o.id, 'missing', {
    key: 'second',
    version: updated.version,
    productId: 'a',
    quantity: 1,
  });
  assert.equal(updated.total, 0);
  assert.equal(updated.status, 'cancelled');
  assert.equal(store.catalog().products[0].stock, 8);
});
test('电话确认替换低价商品，直接调整应收而非退差价', (t) => {
  const { store, create } = setup(t);
  const o = create();
  store.action(owner, o.id, 'accept');
  assert.throws(() => store.action(owner, o.id, 'replace', { productId: 'a', replacementId: 'b' }));
  const updated = store.action(owner, o.id, 'replace', {
    productId: 'a',
    replacementId: 'b',
    customerConfirmed: true,
    note: '电话同意',
  });
  assert.equal(updated.total, 300);
  assert.equal(updated.originalTotal, 400);
  assert.deepEqual(updated.refunds, []);
});
test('送达不等于收款；仅店主可登记精确金额，重复登记不重复入账', (t) => {
  const { store, create, finish } = setup(t);
  const o = create();
  assert.throws(() =>
    store.action(owner, o.id, 'collect', { amount: 400, method: 'cash', confirmed: true })
  );
  finish(o.id);
  assert.equal(store.list(customer)[0].collectionStatus, 'uncollected');
  assert.throws(
    () => store.action(customer, o.id, 'collect', { amount: 400, method: 'cash', confirmed: true }),
    { status: 403 }
  );
  assert.throws(() =>
    store.action(owner, o.id, 'collect', { amount: 1, method: 'cash', confirmed: true })
  );
  const data = { amount: 400, method: 'cash', confirmed: true };
  store.action(owner, o.id, 'collect', data);
  store.action(owner, o.id, 'collect', data);
  assert.equal(store.list(customer)[0].collectedAmount, 400);
  assert.equal(store.admin(owner).audit.filter((a) => a.action === 'collect').length, 1);
});
test('未收款不能退款；线下退款须确认，幂等且累计不超实收', (t) => {
  const { store, create, finish } = setup(t);
  const o = create();
  finish(o.id);
  assert.throws(
    () =>
      store.action(owner, o.id, 'refund', {
        amount: 100,
        reason: '测试',
        confirmed: true,
        key: 'r',
      }),
    /未收款/
  );
  const paid = store.action(owner, o.id, 'collect', {
    amount: 400,
    method: 'wechat',
    confirmed: true,
  });
  assert.throws(
    () =>
      store.action(owner, o.id, 'refund', {
        amount: 100,
        reason: '测试',
        key: 'r',
        version: paid.version,
      }),
    /确认/
  );
  const data = {
    amount: 100,
    version: paid.version,
    reason: '现金退还',
    confirmed: true,
    key: 'r',
  };
  store.action(owner, o.id, 'refund', data);
  store.action(owner, o.id, 'refund', data);
  assert.equal(store.list(customer)[0].refunds.length, 1);
  assert.equal(store.list(customer)[0].refunds[0].mode, 'offline');
  assert.equal(store.list(customer)[0].refunds[0].status, 'succeeded');
  assert.throws(
    () =>
      store.action(owner, o.id, 'refund', {
        ...data,
        key: 'r2',
        amount: 301,
        version: paid.version + 1,
      }),
    /超过/
  );
});
test('货到付款禁止放门口，拒单取消没有退款', (t) => {
  const { store, body, create } = setup(t);
  assert.throws(
    () => store.create(customer, { ...body, leaveAtDoor: true, leaveNote: '门口' }),
    /当面/
  );
  const o = create();
  store.action(owner, o.id, 'reject');
  assert.equal(store.list(customer)[0].refunds.length, 0);
});
test('旧版演示订单仅查看，不自动改写或占新单容量', (t) => {
  const { store, repo, create, advance } = setup(t);
  const o = create();
  repo.transaction({}, (s) => {
    s.orders[0].paymentMode = 'development';
  });
  advance(3600000);
  assert.equal(store.list(customer)[0].status, 'awaiting_acceptance');
  assert.equal(store.catalog().immediateLoad, 0);
  assert.throws(() => store.action(owner, o.id, 'accept'), { status: 409 });
});
