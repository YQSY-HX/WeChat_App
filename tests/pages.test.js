const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Store } = require('../server/domain');
const { Repository } = require('../server/repository');
const { createServer } = require('../server');
const api = require('../miniprogram/utils/api');
const basket = require('../miniprogram/utils/store');
const owner = { id: 'shop-1', role: 'owner' };
const initial = Date.parse('2026-10-29T12:00:00+08:00');

// 真正的 HTTP 处理、SQLite 和页面方法，仅替代 wx.request、页面容器和设备存储。
function page(name) {
  let definition;
  global.Page = (obj) => {
    definition = obj;
  };
  const path = require.resolve('../miniprogram/pages/' + name + '/index.js');
  delete require.cache[path];
  require(path);
  return {
    ...definition,
    data: structuredClone(definition.data),
    setData(patch) {
      for (const [field, value] of Object.entries(patch)) {
        const path = field.split('.');
        const last = path.pop();
        path.reduce((p, key) => p[key], this.data)[last] = structuredClone(value);
      }
    },
  };
}

async function setup(t) {
  let now = initial;
  const clock = () => now;
  const repo = new Repository();
  const store = new Store(repo, clock);
  const ownerKey = randomUUID();
  const server = createServer({ store, ownerKey, clock });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    repo.close();
    delete global.wx;
    delete global.Page;
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const memory = new Map();
  const messages = [];
  const requests = [];
  let drop, hold, malformed;
  global.wx = {
    getStorageSync: (k) => structuredClone(memory.get(k)),
    setStorageSync: (k, v) => memory.set(k, structuredClone(v)),
    removeStorageSync: (k) => memory.delete(k),
    showModal: (o) => messages.push(o.content),
    showToast: (o) => messages.push(o.title),
    navigateTo() {},
    vibrateLong() {},
    async request({ url, method, data, header, success, fail }) {
      const path = new URL(url).pathname;
      requests.push({ method, path, data });
      const response = await fetch(base + path + new URL(url).search, {
        method,
        headers: header,
        body: JSON.stringify(data),
      });
      const json = await response.json();
      if (malformed === path && response.ok) {
        malformed = null;
        return success({ statusCode: response.status, data: {} });
      }
      if (drop === method + ' ' + path && response.ok) {
        drop = null;
        return fail({ errMsg: 'timeout' });
      }
      if (hold && hold.path === path) {
        const wait = hold;
        hold = null;
        wait.ready();
        await wait.blocked;
      }
      success({ statusCode: response.status, data: json });
    },
  };
  const product = store.product(owner, {
    id: 'p',
    name: '纸巾',
    category: '日用',
    spec: '1包',
    price: 200,
    stock: 50,
  });
  const slots = [
    { start: '14:00', end: '15:00', capacity: 1 },
    { start: '16:00', end: '17:00', capacity: 1 },
  ];
  const settings = store.settings(owner, {
    version: 0,
    enabled: true,
    name: '小店',
    phone: '13800000000',
    community: '测试',
    buildings: ['1栋', '2栋'],
    slots,
  });
  const cart = page('cart');
  basket.change('p', 2, 50);
  await cart.load();
  Object.assign(cart.data, { name: '测试顾客', phone: '13800000001', room: '201' });
  cart.building({ detail: { value: '1' } });
  return {
    cart,
    settings,
    store,
    slots,
    product,
    ownerKey,
    requests,
    messages,
    memory,
    base,
    advance: (ms) => {
      now += ms;
    },
    drop: (path) => {
      drop = 'POST ' + path;
    },
    malformed: (path) => {
      malformed = path;
    },
    hold(path) {
      let ready, resume;
      const arrived = new Promise((r) => {
        ready = r;
      });
      const blocked = new Promise((r) => {
        resume = r;
      });
      hold = { path, ready, blocked };
      return { arrived, resume };
    },
  };
}

test('购物车按楼栋和时段保留选择，失效后必须重选，不能自动选第一项', async (t) => {
  const { cart, settings, slots, store } = await setup(t);
  cart.mode({ detail: { value: 'scheduled' } });
  cart.slot({ detail: { value: '1' } });
  const first = store.settings(owner, {
    version: settings.version,
    buildings: ['2栋', '1栋'],
    slots: [slots[1]],
  });
  await cart.load();
  assert.equal(cart.data.settings.buildings[cart.data.buildingIndex], '2栋');
  assert.equal(cart.data.slots[cart.data.slotIndex].end, Date.parse('2026-10-29T17:00:00+08:00'));
  store.settings(owner, {
    version: first.version,
    buildings: ['1栋'],
    slots: [{ ...slots[1], end: '17:30' }],
  });
  await cart.load();
  await cart.load();
  await cart.submit();
  assert.equal(store.list(owner).length, 0);
  cart.building({ detail: { value: '0' } });
  await cart.submit();
  assert.equal(store.list(owner).length, 0);
  cart.slot({ detail: { value: '0' } });
  await cart.submit();
  assert.equal(store.list(owner)[0].address.building, '1栋');
});

test('订单成功回包丢失，重建页面核对后只扣一次库存，不缓存姓名和电话', async (t) => {
  const { cart, store, memory, drop, requests } = await setup(t);
  drop('/api/orders');
  await Promise.all([cart.submit(), cart.submit()]);
  assert.equal(store.list(owner).length, 1);
  assert.doesNotMatch(JSON.stringify([...memory]), /测试顾客|13800000001/);
  const reopened = page('cart');
  await reopened.load();
  await reopened.submit();
  assert.equal(store.catalog().products[0].stock, 48);
  assert.equal(store.catalog().immediateLoad, 1);
  assert.equal(requests.filter((r) => r.method === 'POST' && r.path === '/api/orders').length, 1);
  assert.deepEqual(basket.cart(), {});
  basket.change('p', 2, 48);
  await cart.load();
  await cart.submit();
  assert.equal(store.list(owner).length, 2);
});

test('商品变化需顾客重新提交，首次失败不扣库存，第二次按新价下单', async (t) => {
  const { cart, store, product, messages } = await setup(t);
  store.product(owner, { ...product, price: 350, spec: '3包' });
  await cart.submit();
  assert.equal(store.catalog().products[0].stock, 50);
  assert.equal(cart.data.total, '7.00');
  assert.ok(messages.some((m) => m.includes('3包') && m.includes('3.50')));
  await cart.submit();
  assert.equal(store.list(owner)[0].total, 700);
});

test('本机顾客并发请求只创建一个身份，24 小时后仍能查到原订单', async (t) => {
  const { cart, advance, requests } = await setup(t);
  await Promise.all([cart.submit(), api.call('/api/orders')]);
  const [o] = await api.call('/api/orders');
  assert.equal(requests.filter((r) => r.path === '/api/dev/session').length, 1);
  advance(86400001);
  const results = await Promise.all([api.call('/api/orders'), api.call('/api/orders')]);
  assert.equal(results[0][0].id, o.id);
  assert.equal(results[1][0].status, 'cancelled');
  assert.equal(requests.filter((r) => r.path === '/api/dev/session').length, 2);
  advance(29 * 86400000);
  assert.equal((await api.call('/api/orders'))[0].id, o.id);
});

test('新版接续仍有效的旧顾客身份，凭证全部到期时不静默切换身份', async (t) => {
  const { cart, advance, memory, store } = await setup(t);
  await cart.submit();
  const userId = memory.get('customer-id');
  memory.delete('customer-id');
  memory.delete('customer-refresh');
  const [original] = await api.call('/api/orders');
  assert.equal(original.userId, userId);
  assert.ok(memory.get('customer-refresh'));
  advance(31 * 86400000);
  const orders = page('orders');
  await orders.load();
  assert.equal(orders.data.expired, true);
  assert.equal(memory.get('customer-id'), userId);
  assert.equal(store.list(owner).length, 1);
  wx.showModal = (o) => o.success({ confirm: true });
  const loaded = new Promise((resolve) => {
    const originalLoad = orders.load.bind(orders);
    orders.load = () => originalLoad().then(resolve);
  });
  orders.newIdentity();
  await loaded;
  assert.notEqual(memory.get('customer-id'), userId);
  assert.equal(orders.data.expired, false);
  assert.deepEqual(orders.data.orders, []);
});

test('购物车核对请求也丢失时继续锁住原标识，不能直接生成新单', async (t) => {
  const { cart, store, drop } = await setup(t);
  drop('/api/orders');
  await cart.submit();
  const key = basket.pending().key;
  drop('/api/orders/resolve');
  await cart.load();
  assert.equal(basket.pending().key, key);
  assert.equal(cart.data.pending, true);
  await cart.submit();
  assert.equal(basket.pending(), null);
  assert.equal(store.list(owner).length, 1);
  assert.equal(store.catalog().products[0].stock, 48);
});

test('核对先于下单到达，顾客重新下单后迟到的原请求不能再扣库存', async (t) => {
  const { cart, store, requests } = await setup(t);
  const send = wx.request;
  let delayed;
  // 手机先收到超时。保留首个请求，等顾客完成核对与第二次提交后再送到真实 HTTP 服务。
  wx.request = (options) => {
    if (!delayed && options.method === 'POST' && new URL(options.url).pathname === '/api/orders') {
      delayed = options;
      return options.fail({ errMsg: 'timeout' });
    }
    return send(options);
  };
  await cart.submit();
  assert.equal(basket.pending().key, delayed.data.key);
  assert.equal(store.list(owner).length, 0);
  await cart.load();
  assert.equal(requests.filter((r) => r.path === '/api/orders/resolve').length, 1);
  assert.equal(basket.pending(), null);
  assert.equal(basket.cart().p, 2);
  assert.equal(store.catalog().products[0].stock, 50);

  await cart.submit();
  const [placed] = store.list(owner);
  assert.notEqual(placed.key, delayed.data.key);
  let late;
  await send({ ...delayed, success: (result) => (late = result), fail: assert.fail });
  assert.deepEqual(
    {
      status: late.statusCode,
      code: late.data.code,
      orders: store.list(owner).length,
      stock: store.catalog().products[0].stock,
      occupied: store.catalog().immediateLoad,
    },
    { status: 409, code: 'CLOSED', orders: 1, stock: 48, occupied: 1 }
  );
  assert.deepEqual(
    store.list(owner).map((order) => order.id),
    [placed.id]
  );
  assert.deepEqual(basket.cart(), {});
});

test('请求显示成功但响应内容残缺时，购物车只在核对到正确订单后清空', async (t) => {
  const { cart, store, malformed } = await setup(t);
  malformed('/api/orders');
  await cart.submit();
  assert.equal(basket.cart().p, 2);
  assert.ok(basket.pending());
  malformed('/api/orders/resolve');
  await cart.load();
  assert.ok(basket.pending());
  await cart.load();
  assert.deepEqual(basket.cart(), {});
  assert.equal(store.list(owner).length, 1);
});

test('本地标识保存失败时不发单，购物车保持原样', async (t) => {
  const { cart, requests, store } = await setup(t);
  await api.customer();
  const save = wx.setStorageSync;
  wx.setStorageSync = (key, value) => {
    if (key === 'pending-checkout-v1') throw new Error('空间不足');
    save(key, value);
  };
  await cart.submit();
  assert.equal(store.list(owner).length, 0);
  assert.equal(
    requests.some((r) => r.path === '/api/orders' && r.method === 'POST'),
    false
  );
  assert.equal(basket.cart().p, 2);
});

test('工作台手动刷新更新配置，旧草稿不覆盖暂停，单独恢复只发送暂停字段和版本', async (t) => {
  const { store, settings, ownerKey, requests } = await setup(t);
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  const stale = page('admin');
  await stale.load();
  store.settings(owner, { version: settings.version, pause: 'immediate' });
  await admin.load({ type: 'tap' });
  assert.equal(admin.data.settings.pause, 'immediate');
  stale.field({ currentTarget: { dataset: { key: 'etaMinutes' } }, detail: { value: '15' } });
  await stale.saveSettings();
  assert.equal(stale.data.conflict, true);
  assert.equal(stale.data.settings.etaMinutes, 15);
  assert.equal(stale.data.liveSettings.pause, 'immediate');
  assert.equal(store.catalog().settings.pause, 'immediate');
  assert.equal(store.catalog().settings.etaMinutes, 10);
  await admin.toggleImmediate();
  const update = requests.filter((r) => r.method === 'PUT').at(-1);
  assert.deepEqual(Object.keys(update.data).sort(), ['pause', 'version']);
  assert.equal(store.catalog().settings.pause, 'none');
});

test('快速暂停时保留编辑中的配置，保存草稿时不会恢复即时', async (t) => {
  const { store, ownerKey } = await setup(t);
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  admin.field({ currentTarget: { dataset: { key: 'etaMinutes' } }, detail: { value: '15' } });
  await admin.toggleImmediate();
  assert.equal(store.catalog().settings.pause, 'immediate');
  assert.equal(store.catalog().settings.etaMinutes, 10);
  assert.equal(admin.data.settings.etaMinutes, 15);
  assert.equal(admin.data.conflict, false);
  await admin.saveSettings();
  assert.equal(store.catalog().settings.etaMinutes, 15);
  assert.equal(store.catalog().settings.pause, 'immediate');
});

test('暂停即时后购物车保留原选择，明确改为预约后才提交', async (t) => {
  const { store, cart, settings, requests } = await setup(t);
  store.settings(owner, { version: settings.version, pause: 'immediate' });
  await cart.load();
  assert.ok(cart.data.immediateBlocked);
  assert.equal(cart.data.closed, '');
  assert.equal(cart.data.mode, 'now');
  await cart.submit();
  assert.equal(requests.filter((r) => r.path === '/api/orders').length, 0);
  cart.mode({ detail: { value: 'scheduled' } });
  cart.slot({ detail: { value: '0' } });
  await cart.submit();
  assert.equal(store.list(owner)[0].mode, 'scheduled');
});

test('店主退出后丢弃迟到的刷新结果，原会话失效', async (t) => {
  const { cart, ownerKey, hold, memory, base } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  const token = memory.get('owner-token');
  const late = hold('/api/admin/tasks');
  const pending = admin.load(true);
  await late.arrived;
  await admin.logout();
  late.resume();
  await pending;
  assert.equal(admin.data.logged, false);
  assert.deepEqual(admin.data.orders, []);
  assert.equal(memory.has('owner-token'), false);
  const response = await fetch(base + '/api/admin', {
    headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(response.status, 401);
});

test('订单更新比旧轮询先返回，迟到响应不会覆盖缺货减免结果', async (t) => {
  const { cart, ownerKey, store, hold } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const o = store.list(owner)[0];
  store.action(owner, o.id, 'accept');
  const d = page('detail');
  d.onLoad({ id: o.id, owner: '1' });
  await d.load();
  const late = hold('/api/orders/' + o.id);
  const pending = d.load(true);
  await late.arrived;
  try {
    await d.run('missing', { quantity: 1, productId: 'p' });
  } finally {
    late.resume();
  }
  await pending;
  assert.equal(d.data.order.total, 200);
  assert.equal(store.list(owner)[0].total, 200);
});

test('缺货和退款回包丢失后，重新打开可核对原操作并允许主动再次退款', async (t) => {
  const { cart, store, ownerKey, drop } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const { id } = store.list(owner)[0];
  store.action(owner, id, 'accept');
  const reopen = async () => {
    const d = page('detail');
    d.onLoad({ id, owner: '1' });
    await d.load();
    return d;
  };
  let d = await reopen();
  drop('/api/orders/' + id + '/missing');
  await d.run('missing', { productId: 'p', quantity: 1 });
  d = await reopen();
  assert.equal(d.data.order.total, 200);
  assert.equal(d.data.order.status, 'accepted');
  for (const a of ['pick', 'dispatch', 'deliver']) store.action(owner, id, a);
  store.action(owner, id, 'collect', { amount: 200, confirmed: true, method: 'cash' });
  d = await reopen();
  const entry = { amount: 100, reason: '退还', confirmed: true };
  drop('/api/orders/' + id + '/refund');
  await d.run('refund', entry);
  d = await reopen();
  assert.equal(d.data.order.refunds.length, 1);
  assert.equal(d.data.order.netDisplay, '1.00');
  await d.run('refund', entry);
  assert.equal(d.data.order.refunds.length, 2);
  assert.equal(d.data.order.netDisplay, '0.00');
});
// 待办、历史分页和异常交付均经过实际 HTTP 与页面方法。
test('店主打开设置也能发现已有待办和新单，使用服务端倒计时，保留原草稿', async (t) => {
  const { cart, store, requests, messages, ownerKey, advance } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const admin = page('admin');
  admin.setData({ tab: 'settings' });
  advance(25000);
  await admin.load();
  assert.equal(admin.data.count, 1);
  assert.equal(admin.data.orders[0].deadlineLabel, '2分35秒');
  assert.equal(messages.filter((m) => m.includes('待接订单')).length, 1);
  admin.field({ currentTarget: { dataset: { key: 'etaMinutes' } }, detail: { value: '22' } });
  const submitted = requests.find((r) => r.method === 'POST' && r.path === '/api/orders');
  store.create({ role: 'customer', id: 'second' }, { ...submitted.data, key: 'second' });
  advance(5000);
  await admin.load(true);
  await admin.load(true);
  assert.equal(admin.data.count, 2);
  assert.equal(admin.data.orders[0].deadlineLabel, '2分30秒');
  assert.equal(admin.data.settings.etaMinutes, 22);
  assert.equal(messages.filter((m) => m.includes('待接订单')).length, 2);
  assert.equal(requests.at(-1).path, '/api/admin/tasks');
  assert.equal(requests.filter((r) => r.path === '/api/admin/workbench').length, 1);
  assert.equal(requests.filter((r) => r.path === '/api/admin').length, 0);
  advance(180000);
  await admin.load(true);
  assert.equal(admin.data.count, 0);
  assert.equal(admin.data.orders.length, 0);
  assert.equal(admin.data.dirty, true);
});
test('详情和待办同时刷新，延迟的待办仍可提醒第二单，退出后不会回显', async (t) => {
  const { cart, store, requests, messages, ownerKey, hold } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const d = page('detail');
  const id = store.list(owner)[0].id;
  d.onLoad({ id, owner: '1' });
  const watch = require('../miniprogram/utils/watch');
  const delayed = hold('/api/admin/tasks');
  const poll = watch.poll(d);
  await delayed.arrived;
  try {
    await d.load();
    assert.equal(d.data.order.deadlineLabel, '3分00秒');
    assert.equal(requests.at(-1).path, '/api/orders/' + id);
  } finally {
    delayed.resume();
  }
  await poll;
  assert.equal(d.data.count, 1);
  const input = requests.find((r) => r.method === 'POST' && r.path === '/api/orders');
  store.create({ id: 'second', role: 'customer' }, { ...input.data, key: 'second' });
  await watch.poll(d);
  assert.equal(d.data.count, 2);
  assert.equal(messages.filter((m) => m.includes('待接订单')).length, 2);
  const late = hold('/api/admin/tasks');
  const last = watch.poll(d);
  await late.arrived;
  d.onHide();
  late.resume();
  await last;
  assert.equal(d.checkingTasks, null);
  assert.equal(d.taskSnapshot, null);
});
test('预约进入准备窗口只提醒一次，处理后停止提醒，弱网恢复可重新检查', async (t) => {
  const { cart, store, messages, ownerKey, advance, malformed } = await setup(t);
  cart.mode({ detail: { value: 'scheduled' } });
  cart.slot({ detail: { value: '0' } });
  await cart.submit();
  const id = store.list(owner)[0].id;
  store.action(owner, id, 'accept');
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  assert.equal(admin.data.orders[0].prepare, false);
  advance(105 * 60000);
  malformed('/api/admin/tasks');
  await admin.load(true);
  assert.ok(admin.data.taskError);
  await admin.load(true);
  assert.equal(admin.data.taskError, '');
  assert.equal(admin.data.watchFailures.poll, 1);
  assert.equal(admin.data.orders[0].prepare, true);
  await admin.load(true);
  assert.equal(messages.filter((m) => m.includes('准备时间')).length, 1);
  store.action(owner, id, 'pick');
  await admin.load(true);
  assert.equal(admin.data.orders[0].prepare, false);
});
test('订单列表与账本逐页加载，筛选从头读取，详情不再请求全部订单和商品', async (t) => {
  const { cart, store, requests, ownerKey } = await setup(t);
  await cart.submit();
  const { userId } = store.list(owner)[0];
  const payload = requests.find((r) => r.method === 'POST' && r.path === '/api/orders').data;
  const actor = { role: 'customer', id: userId };
  for (let i = 0; i < 21; i++) {
    const o = store.create(actor, { ...payload, key: 'archive-' + i });
    store.action(actor, o.id, 'cancel');
  }
  const list = page('orders');
  await list.load();
  assert.equal(list.data.orders.length, 20);
  assert.equal(list.data.activeCount, 1);
  await list.more();
  assert.equal(new Set(list.data.orders.map((o) => o.id)).size, 22);
  assert.equal(list.data.next, null);
  await list.filter({ currentTarget: { dataset: { filter: 'active' } } });
  assert.equal(list.data.orders.length, 1);
  assert.equal(list.data.orders[0].summary, '纸巾 ×2');
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  assert.equal(admin.data.orders.length, 1);
  assert.deepEqual(admin.data.ledger, []);
  await admin.tab({ currentTarget: { dataset: { tab: 'refunds' } } });
  assert.equal(admin.data.ledger.length, 20);
  await admin.moreLedger();
  assert.equal(admin.data.ledger.length, 22);
  assert.equal(admin.data.ledgerNext, null);
  const d = page('detail');
  const id = admin.data.orders[0].id;
  store.action(owner, id, 'accept');
  d.onLoad({ id, owner: '1' });
  requests.length = 0;
  await d.load();
  assert.deepEqual(
    requests.map((r) => r.path),
    ['/api/orders/' + id]
  );
  assert.equal(d.data.order.status, 'accepted');
});
test('店主登记未交付，查回回包丢失的退货，不重复补回库存', async (t) => {
  const { cart, store, ownerKey, drop } = await setup(t);
  await cart.submit();
  const id = store.list(owner)[0].id;
  for (const action of ['accept', 'pick', 'dispatch']) store.action(owner, id, action);
  await api.login(ownerKey);
  const d = page('detail');
  d.onLoad({ id, owner: '1' });
  await d.load();
  await d.run('fail_delivery', { reason: '顾客不在' });
  assert.equal(d.data.order.status, 'delivery_failed');
  drop('/api/orders/' + id + '/return_goods');
  await d.run('return_goods', { quantities: [1], confirmed: true });
  assert.equal(d.data.order.status, 'cancelled');
  assert.equal(d.data.order.dueDisplay, '0.00');
  assert.equal(store.catalog().products[0].stock, 49);
  assert.equal(store.admin(owner).audit.filter((r) => r.action === 'return_goods').length, 1);
});
test('服务端成功后返回未识别的 401，前端不能自动重发下单或丢弃原标识', async (t) => {
  const { cart, store, requests, memory } = await setup(t);
  await api.customer();
  const before = memory.get('customer-token');
  const real = wx.request;
  wx.request = (options) =>
    real({
      ...options,
      success: (r) => {
        if (new URL(options.url).pathname === '/api/orders' && r.statusCode === 201)
          return options.success({ statusCode: 401, data: { error: '网关超时' } });
        options.success(r);
      },
    });
  await cart.submit();
  assert.equal(memory.get('customer-token'), before);
  assert.ok(basket.pending());
  assert.equal(requests.filter((r) => r.path === '/api/orders' && r.method === 'POST').length, 1);
  await cart.load();
  assert.equal(basket.pending(), null);
  assert.equal(store.list(owner).length, 1);
  assert.equal(store.catalog().products[0].stock, 48);
});

test('店主在购物车查看待单，切页停止监听，退出后清除入口且不再请求', async (t) => {
  const { cart, ownerKey, requests } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const watch = require('../miniprogram/utils/watch');
  await watch.poll(cart);
  assert.equal(cart.data.count, 1);
  assert.equal(requests.at(-1).path, '/api/admin/tasks');
  cart.onHide();
  await page('admin').logout();
  const before = requests.length;
  watch.start(cart);
  assert.equal(cart.data.count, 0);
  assert.equal(requests.length, before);
  cart.onUnload();
});

test('照片写入中途退出，迟到的结果不预览并请求清理本机文件', async (t) => {
  const { ownerKey } = await setup(t);
  const image = await api.call('/api/media', 'POST', {
    mime: 'image/png',
    base64:
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCA6XWZfMAAAAASUVORK5CYII=',
  });
  await api.login(ownerKey);
  const d = page('detail');
  d.onLoad({ owner: '1', id: 'test-only' });
  d.data.order = { aftersales: [{ id: 'after', photos: [image.id] }] };
  let release,
    writing,
    previews = 0;
  const written = [],
    removed = [];
  const started = new Promise((resolve) => {
    writing = resolve;
  });
  wx.env = { USER_DATA_PATH: 'mock' };
  wx.getFileSystemManager = () => ({
    writeFile: ({ filePath, success }) => {
      written.push(filePath);
      release = success;
      writing();
    },
    unlink: ({ filePath }) => removed.push(filePath),
  });
  wx.showLoading = () => {};
  wx.hideLoading = () => {};
  wx.previewImage = () => {
    previews++;
  };
  const pending = d.viewPhotos({ currentTarget: { dataset: { id: 'after' } } });
  await started;
  await page('admin').logout();
  release();
  await pending;
  assert.equal(d.data.order, null);
  assert.equal(previews, 0);
  assert.deepEqual(removed, written);
  assert.equal(written.length, 1);
});

test('回到登录前已离开的页面，延迟到达的店主登录响应不会留下本地授权', async (t) => {
  const { ownerKey, hold, memory } = await setup(t);
  const admin = page('admin');
  admin.setData({ key: ownerKey });
  const pending = hold('/api/dev/session');
  const loading = admin.login();
  await pending.arrived;
  admin.onUnload();
  pending.resume();
  await loading;
  assert.equal(memory.has('owner-token'), false);
  assert.equal(admin.data.logged, false);
});
test('同一张订单的店主详情已成功操作，在途待办不能重新触发接单提示', async (t) => {
  const { cart, ownerKey, store, hold, messages } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const d = page('detail');
  d.onLoad({ owner: '1', id: store.list(owner)[0].id });
  await d.load();
  const watch = require('../miniprogram/utils/watch');
  const deferred = hold('/api/admin/tasks');
  const pending = watch.poll(d);
  await deferred.arrived;
  try {
    await d.run('accept');
  } finally {
    deferred.resume();
  }
  await pending;
  assert.equal(d.data.order.status, 'accepted');
  assert.equal(messages.filter((m) => m.includes('待接订单')).length, 0);
});
test('退出店主身份即时清理页面栈和当前预览，保留原顾客登录', async (t) => {
  const { cart, store, ownerKey, memory } = await setup(t);
  await cart.submit();
  const token = memory.get('customer-token');
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  const d = page('detail');
  d.onLoad({ id: store.list(owner)[0].id, owner: '1' });
  await d.load();
  assert.equal(d.data.order.address.room, '201');
  const removed = [];
  wx.getFileSystemManager = () => ({ unlink: ({ filePath }) => removed.push(filePath) });
  d.previews = ['test-preview'];
  global.getCurrentPages = () => [cart, admin, d];
  t.after(() => {
    delete global.getCurrentPages;
  });
  await admin.logout();
  assert.equal(d.data.order, null);
  assert.deepEqual(removed, ['test-preview']);
  assert.equal(memory.get('customer-token'), token);
  assert.equal(admin.data.logged, false);
  assert.equal(d.data.count, 0);
});
test('营业时间外店主保存预约限制后可继续看时段，购物车不再发送新订单', async (t) => {
  const { advance, cart, store, ownerKey, requests } = await setup(t);
  advance(11 * 3600000);
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  admin.bookingWithinHours({ detail: { value: true } });
  await admin.saveSettings();
  assert.equal(store.catalog().settings.bookingWithinHours, true);
  await cart.load();
  assert.ok(cart.data.slots.length);
  assert.match(cart.data.closed, /期间提交/);
  cart.mode({ detail: { value: 'scheduled' } });
  cart.slot({ detail: { value: '0' } });
  await cart.submit();
  assert.equal(
    requests.some((r) => r.path === '/api/orders' && r.method === 'POST'),
    false
  );
  assert.equal(store.list(owner).length, 0);
});
test('电话确认期间另一台设备更改替换商品规格，原订单和库存保持不变', async (t) => {
  const { cart, store, ownerKey, messages } = await setup(t);
  await cart.submit();
  const replacement = store.product(owner, {
    id: 'q',
    name: '抽纸',
    spec: '1包',
    category: '日用',
    price: 180,
    stock: 10,
  });
  const { id } = store.list(owner)[0];
  store.action(owner, id, 'accept');
  await api.login(ownerKey);
  const d = page('detail');
  d.onLoad({ id, owner: '1' });
  await d.load();
  let confirm;
  wx.showActionSheet = (options) => options.success({ tapIndex: 0 });
  wx.showModal = (options) => {
    if (options.editable) confirm = options.success;
    else messages.push(options.content);
  };
  let pending;
  const run = d.run.bind(d);
  d.run = (...args) => (pending = run(...args));
  await d.replace({ currentTarget: { dataset: { id: 'p' } } });
  store.product(owner, { ...replacement, spec: '半包' });
  confirm({ confirm: true, content: '同意换一包' });
  await pending;
  assert.ok(messages.some((m) => m.includes('替换商品已变化')));
  assert.equal(d.data.order.total, 400);
  assert.equal(store.catalog().products.find((p) => p.id === 'q').stock, 10);
  assert.equal(store.detail(owner, id).order.lines[0].replacement, undefined);
});
test('前台振动和弹窗失败单独计数，保留待办，退出后迟到的失败回调不污染新会话', async (t) => {
  const { cart, ownerKey } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const admin = page('admin');
  let failed, late;
  wx.vibrateLong = ({ fail }) => {
    late = fail;
  };
  wx.showToast = ({ fail }) => {
    failed = fail;
  };
  await admin.load();
  assert.equal(admin.data.count, 1);
  assert.equal(admin.data.taskError, '');
  assert.deepEqual(admin.data.watchFailures, {});
  const previous = failed;
  previous();
  previous();
  await admin.load(true);
  assert.deepEqual(admin.data.watchFailures, { toast: 1 });
  await admin.logout();
  await api.login(ownerKey);
  wx.vibrateLong = () => {
    throw new Error('device');
  };
  wx.showToast = () => {};
  await admin.load();
  late();
  await admin.load(true);
  assert.equal(admin.data.count, 1);
  assert.equal(admin.data.taskError, '');
  assert.deepEqual(admin.data.watchFailures, { vibrate: 1 });
  await admin.logout();
});

test('待接单三段提醒每段一次，超时取消后不再响，今日漏单可见', async (t) => {
  const { cart, ownerKey, advance, messages } = await setup(t);
  await cart.submit();
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  advance(119999);
  await admin.load(true);
  assert.equal(admin.data.urgentCount, 0);
  advance(1);
  await admin.load(true);
  await admin.load(true);
  assert.equal(admin.data.urgentCount, 1);
  assert.equal(admin.data.orders[0].urgent, true);
  advance(40000);
  await admin.load(true);
  await admin.load(true);
  advance(20000);
  await admin.load(true);
  assert.equal(admin.data.missed, 1);
  assert.equal(admin.data.orders.length, 0);
  assert.equal(admin.data.urgentCount, 0);
  assert.equal(messages.filter((x) => x.includes('待接订单')).length, 3);
  assert.ok(messages.some((x) => x.includes('20 秒')));
});

test('离线保护可保存，店主离开后丢弃迟到待办，不续期，恢复时保留未保存的设置', async (t) => {
  const { ownerKey, store, hold, requests, advance } = await setup(t);
  await api.login(ownerKey);
  const admin = page('admin');
  await admin.load();
  admin.requireDuty({ detail: { value: true } });
  await admin.saveSettings();
  assert.equal(store.catalog().settings.requireDuty, true);
  assert.equal(admin.data.dutyCount, 1);
  const confirmations = () => requests.filter((x) => x.path === '/api/admin/duty').length;
  const before = confirmations();
  advance(25000);
  const late = hold('/api/admin/tasks');
  const pending = admin.load(true);
  await late.arrived;
  admin.onHide();
  late.resume();
  await pending;
  assert.equal(confirmations(), before);
  advance(5000);
  assert.match(store.catalog().closed, /暂未在线/);
  let signal;
  wx.onNetworkStatusChange = (cb) => (signal = cb);
  wx.offNetworkStatusChange = (cb) => {
    assert.equal(signal, cb);
    signal = null;
  };
  const network = require('../miniprogram/utils/network');
  network.start(admin);
  try {
    admin.field({ currentTarget: { dataset: { key: 'etaMinutes' } }, detail: { value: '26' } });
    await signal({ isConnected: false });
    assert.equal(admin.data.offline, true);
    await signal({ isConnected: true });
    assert.equal(admin.data.offline, false);
    assert.equal(admin.data.settings.etaMinutes, 26);
    assert.equal(store.catalog().settings.etaMinutes, 10);
    assert.equal(store.catalog().closed, '');
    assert.equal(admin.data.dutyCount, 1);
    assert.equal(confirmations(), before + 1);
  } finally {
    admin.onHide();
  }
  assert.equal(signal, null);
});

test('下单成功后响应丢失，重连只核对结果，不重复下单', async (t) => {
  const { cart, drop, store, requests } = await setup(t);
  const network = require('../miniprogram/utils/network');
  let signal;
  wx.onNetworkStatusChange = (cb) => (signal = cb);
  wx.offNetworkStatusChange = () => (signal = null);
  network.start(cart);
  try {
    drop('/api/orders');
    await cart.submit();
    assert.ok(basket.pending());
    assert.ok(cart.retryTimer);
    await signal({ isConnected: false });
    await cart.submit();
    assert.equal(cart.retryTimer, null);
    assert.equal(requests.filter((r) => r.path === '/api/orders/resolve').length, 0);
    await signal({ isConnected: true });
    await signal({ isConnected: true });
    assert.equal(cart.data.pending, false);
    assert.equal(basket.pending(), null);
    assert.equal(requests.filter((r) => r.path === '/api/orders').length, 1);
    assert.equal(requests.filter((r) => r.path === '/api/orders/resolve').length, 1);
    assert.equal(store.catalog().products[0].stock, 48);
    assert.equal(store.list(owner).length, 1);
  } finally {
    cart.onHide();
  }
  assert.equal(signal, null);
});

test('顾客详情逐步更新，主页获知送达，只提示一次，历史重载和旧响应都不重复播报', async (t) => {
  const { cart, store, messages, requests, memory, advance } = await setup(t);
  const progress = require('../miniprogram/utils/progress');
  await cart.submit();
  const o = store.list(owner)[0];
  const d = page('detail');
  d.onLoad({ id: o.id });
  await d.load();
  assert.equal(d.data.steps[0].current, true);
  for (const [i, action] of ['accept', 'pick', 'dispatch'].entries()) {
    store.action(owner, o.id, action);
    await d.load(true);
    assert.equal(d.data.steps[i + 1].current, true);
  }
  const during = store.detail(owner, o.id).order;
  const shop = page('shop');
  advance(60000);
  store.action(owner, o.id, 'deliver');
  await progress.poll(shop);
  assert.equal(shop.data.progressNotice.title, '已送达');
  progress.track(shop, [during]);
  await progress.poll(shop);
  await d.load();
  assert.equal(d.data.steps[4].current, true);
  assert.equal(d.data.arrived, '12:01');
  assert.equal(d.data.order.collectionStatus, 'uncollected');
  await page('orders').load();
  assert.equal(messages.filter((x) => x.includes('已送达')).length, 1);
  assert.doesNotMatch(
    JSON.stringify(memory.get('delivery-progress-v1')),
    /room|address|phone|纸巾|201室/
  );
  const before = requests.length;
  await progress.poll(shop);
  assert.equal(requests.length, before);
});
test('离开顾客页面后迟到的进度被丢弃，下个可见页面能收到超时提醒', async (t) => {
  const { cart, messages, hold, advance } = await setup(t);
  const progress = require('../miniprogram/utils/progress');
  await cart.submit();
  advance(180000);
  const shop = page('shop');
  const late = hold('/api/orders/progress');
  const pending = progress.poll(shop);
  await late.arrived;
  shop.onHide();
  late.resume();
  await pending;
  assert.equal(shop.data.progressNotice, undefined);
  await progress.poll(cart);
  assert.match(cart.data.progressNotice.title, /超时未接/);
  assert.equal(messages.filter((x) => x.includes('超时未接')).length, 1);
});
test('顾客进度存储失败不影响下单和查单，不能触发补单', async (t) => {
  const { cart, store, requests } = await setup(t);
  const write = wx.setStorageSync;
  wx.setStorageSync = (key, value) => {
    if (key === 'delivery-progress-v1') throw new Error('磁盘已满');
    write(key, value);
  };
  await cart.submit();
  assert.equal(store.list(owner).length, 1);
  assert.equal(requests.filter((r) => r.path === '/api/orders').length, 1);
  assert.equal(basket.pending(), null);
  const d = page('detail');
  d.onLoad({ id: store.list(owner)[0].id });
  await d.load();
  assert.equal(d.data.progressError, true);
  assert.equal(d.data.order.status, 'awaiting_acceptance');
});
test('微信订阅必须主动点击，拒绝、异常、重复点击、页面离开均不会伪造授权', async (t) => {
  await setup(t);
  const d = page('detail');
  d.onLoad({ id: 'order-1' });
  const template = 'test_delivery_template';
  let reports = 0,
    requests = 0;
  d.request = async (path, method, data) => {
    reports++;
    assert.equal(method, 'POST');
    assert.equal(path, '/api/orders/order-1/subscribe-delivery');
    assert.deepEqual(data, { template, result: 'accept' });
    return { trial: true, recorded: true };
  };
  let decide;
  wx.requestSubscribeMessage = (options) => {
    requests++;
    decide = options;
  };
  await d.subscribe();
  assert.equal(requests, 0);
  d.data.subscription = { template, trial: true };
  const denied = d.subscribe();
  await d.subscribe();
  assert.equal(requests, 1);
  decide.success({ [template]: 'reject' });
  await denied;
  assert.equal(reports, 0);
  const failed = d.subscribe();
  decide.fail();
  await failed;
  assert.equal(reports, 0);
  const late = d.subscribe();
  d.onHide();
  decide.success({ [template]: 'accept' });
  await late;
  assert.equal(reports, 0);
  d.hidden = false;
  const accepted = d.subscribe();
  assert.deepEqual(decide.tmplIds, [template]);
  decide.success({ [template]: 'accept' });
  await accepted;
  await d.subscribe();
  assert.equal(reports, 1);
  assert.equal(d.data.subscription.recorded, true);
});
test('工作台首次加载不完整时不能续期，下一轮恢复整页后才接单', async (t) => {
  const { ownerKey, store, settings, malformed, requests } = await setup(t);
  store.settings(owner, { version: settings.version, requireDuty: true });
  await api.login(ownerKey);
  const admin = page('admin');
  malformed('/api/admin/workbench');
  await admin.load();
  assert.equal(admin.data.logged, false);
  assert.equal(store.catalog().dutyBlocked, true);
  malformed('/api/admin/workbench');
  await admin.load(true);
  assert.equal(requests.at(-1).path, '/api/admin/workbench');
  assert.equal(store.catalog().dutyBlocked, true);
  await admin.load(true);
  assert.equal(admin.data.logged, true);
  assert.equal(admin.data.dutyCount, 1);
  assert.equal(store.catalog().dutyBlocked, false);
});
test('关闭再开启保护不沿用旧回执，过期会话无法恢复新单', async (t) => {
  const { ownerKey, store, settings, advance } = await setup(t);
  await api.login(ownerKey);
  const current = store.settings(owner, { version: settings.version, requireDuty: true });
  const admin = page('admin');
  await admin.load();
  const earlier = await api.ownerRequest('/api/admin/tasks');
  const off = store.settings(owner, { version: current.version, requireDuty: false });
  store.settings(owner, { version: off.version, requireDuty: true });
  await assert.rejects(
    api.ownerRequest('/api/admin/duty', 'POST', { ticket: earlier.dutyTicket }),
    { status: 409 }
  );
  assert.equal(store.catalog().dutyBlocked, true);
  await admin.load();
  assert.equal(store.catalog().dutyBlocked, false);
  advance(86400000);
  await admin.load(true);
  assert.equal(admin.data.logged, false);
  assert.equal(store.catalog().dutyBlocked, true);
});
test('网络恢复核对线下退款，不重放退款请求，离开后不再处理回调', async (t) => {
  const { ownerKey, cart, store, drop, requests } = await setup(t);
  await cart.submit();
  const { id } = store.list(owner)[0];
  for (const a of ['accept', 'pick', 'dispatch', 'deliver']) store.action(owner, id, a);
  store.action(owner, id, 'collect', { amount: 400, confirmed: true, method: 'cash' });
  await api.login(ownerKey);
  const d = page('detail');
  d.onLoad({ owner: '1', id });
  await d.load();
  const route = '/api/orders/' + id + '/refund';
  drop(route);
  await d.run('refund', { amount: 100, confirmed: true, reason: '退差价' });
  assert.equal(d.data.pending, true);
  let signal;
  wx.onNetworkStatusChange = (handler) => (signal = handler);
  wx.offNetworkStatusChange = () => {};
  const network = require('../miniprogram/utils/network');
  network.start(d);
  try {
    await signal({ isConnected: false });
    await signal({ isConnected: true });
    assert.equal(d.data.pending, false);
    assert.equal(d.data.order.refunds.length, 1);
    assert.equal(requests.filter((r) => r.path === route).length, 1);
    assert.equal(requests.filter((r) => r.path === '/api/orders/' + id + '/resolve').length, 1);
  } finally {
    d.onHide();
  }
  const n = requests.length;
  await signal({ isConnected: true });
  assert.equal(requests.length, n);
});
test('真实订阅在顾客同意后重新取微信凭证，中途离开不发送，成功后不再请求', async (t) => {
  await setup(t);
  const d = page('detail');
  d.onLoad({ id: 'order-1' });
  const template = 'live_delivery_template';
  d.data.subscription = { trial: false, recorded: false, template };
  let reports = 0,
    logins = 0;
  wx.requestSubscribeMessage = ({ success }) => success({ [template]: 'reject' });
  wx.login = ({ success }) => {
    logins++;
    success({ code: 'mock-code' });
  };
  d.request = async (path, method, data) => {
    reports++;
    assert.equal(path, '/api/orders/order-1/subscribe-delivery');
    assert.deepEqual(data, { trial: false, template, code: 'mock-code', result: 'accept' });
    return { trial: false, recorded: true };
  };
  await d.subscribe();
  assert.equal(logins, 0);
  wx.requestSubscribeMessage = ({ success }) => success({ [template]: 'accept' });
  const login = wx.login;
  wx.login = (options) => {
    d.onHide();
    login(options);
  };
  await d.subscribe();
  assert.equal(reports, 0);
  d.hidden = false;
  wx.login = login;
  await d.subscribe();
  await d.subscribe();
  assert.equal(reports, 1);
  assert.equal(d.data.subscription.recorded, true);
});
