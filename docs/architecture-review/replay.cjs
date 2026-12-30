// 本次架构审查的复现实验。输出观察值，便于修改前后对比，不计入 npm test。
// 仅使用内存数据库、虚构订单和随机本机端口。不会启动或连接门店开发服务。
const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { Repository } = require('../../server/repository');
const { Store } = require('../../server/domain');
const { createServer } = require('../../server');
const { decorate } = require('../../miniprogram/utils/api');

const owner = { id: 'owner', role: 'owner' };
const customer = { id: 'customer', role: 'customer' };
const noon = Date.parse('2026-10-29T12:00:00+08:00');
const address = { name: '联调', phone: '13800000001', building: '2栋', room: '201' };
const show = (label, data) => console.log(label, JSON.stringify(data));

function fixture() {
  let now = noon;
  const clock = () => now;
  const repo = new Repository(':memory:');
  const store = new Store(repo, clock);
  for (const [id, price] of [
    ['a', 200],
    ['b', 150],
  ]) {
    store.product(owner, {
      id,
      name: '样例' + id,
      spec: '1件',
      category: '测试',
      price,
      stock: 50,
    });
  }
  store.settings(owner, {
    version: 0,
    name: '联调',
    phone: '13800000000',
    community: '样例',
    buildings: ['1栋', '2栋'],
    enabled: true,
    slots: [
      { start: '14:00', end: '15:00', capacity: 1 },
      { start: '16:00', end: '17:00', capacity: 1 },
    ],
  });
  const order = (patch = {}) =>
    store.create(customer, {
      key: 'one',
      mode: 'now',
      items: [{ id: 'a', quantity: 2, price: 200, name: '样例a', spec: '1件' }],
      address: { ...address },
      missing: 'refund_missing',
      leaveAtDoor: false,
      ...patch,
    });
  const act = (id, action, body) => store.action(owner, id, action, body);
  return {
    store,
    repo,
    order,
    act,
    clock,
    advance: (ms) => {
      now += ms;
    },
  };
}

async function run(label, experiment) {
  const state = fixture();
  try {
    const result = await experiment(state);
    if (result) show(label, result);
  } finally {
    state.repo.close();
  }
}

// 加载真实页面 JS，模拟这里用到的少量微信方法，不模拟原生渲染、事件分发或后台生命周期。
function page(name) {
  let definition;
  global.Page = (value) => {
    definition = value;
  };
  require('../../miniprogram/pages/' + name + '/index.js');
  return {
    ...definition,
    data: structuredClone(definition.data),
    setData(patch) {
      Object.assign(this.data, patch);
    },
  };
}

async function pages({ store, clock, advance }) {
  const api = require('../../miniprogram/utils/api');
  const cart = require('../../miniprogram/utils/store');
  const ownerKey = randomUUID();
  const server = createServer({ store, clock, ownerKey });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const base = 'http://127.0.0.1:' + server.address().port;
    const memory = new Map();
    const paths = [];
    let dropResponse = false;
    let delayAdmin = false;
    let resume;
    const held = new Promise((resolve) => {
      resume = resolve;
    });
    let responseReady;
    const ready = new Promise((resolve) => {
      responseReady = resolve;
    });
    global.wx = {
      getStorageSync: (k) => memory.get(k),
      setStorageSync: (k, v) => memory.set(k, v),
      removeStorageSync: (k) => memory.delete(k),
      showToast() {},
      showModal() {},
      navigateTo() {},
      vibrateLong() {},
      async request({ url, method, data, header, success, fail }) {
        const path = new URL(url).pathname;
        paths.push(path);
        let res, output;
        try {
          res = await fetch(base + path, { method, headers: header, body: JSON.stringify(data) });
          output = await res.json();
        } catch (error) {
          return fail(error);
        }
        if (dropResponse && path === '/api/orders' && method === 'POST' && res.ok) {
          dropResponse = false;
          return fail({ errMsg: '模拟服务器已提交、客户端未收到响应' });
        }
        if (delayAdmin && path === '/api/admin/tasks') {
          responseReady();
          await held;
        }
        success({ statusCode: res.status, data: output });
      },
    };
    const c = page('cart');
    cart.change('a', 2, 50);
    await c.load();
    Object.assign(c.data, {
      name: address.name,
      phone: address.phone,
      room: address.room,
      mode: 'scheduled',
    });
    c.building({ detail: { value: '1' } });
    c.slot({ detail: { value: '1' } });
    const selection = () => [
      c.data.settings.buildings[c.data.buildingIndex],
      c.data.room,
      c.data.slots[c.data.slotIndex]?.label,
    ];
    const before = selection();
    await c.load();
    show('购物车重新加载', { before, after: selection() });

    c.mode({ detail: { value: 'now' } });
    c.building({ detail: { value: '0' } });
    dropResponse = true;
    await c.submit();
    const first = await api.call('/api/orders');
    await c.load();
    await c.submit();
    const orders = await api.call('/api/orders');
    show('成功回包丢失后重进并提交', {
      first: first.length,
      afterRetry: orders.length,
      stockBefore: 50,
      stockAfter: store.catalog().products[0].stock,
    });

    await api.login(ownerKey);
    const admin = page('admin');
    await admin.load();
    store.settings(owner, { version: store.catalog().settings.version, pause: 'immediate' });
    await admin.load({ type: 'tap' });
    const displayed = admin.data.settings.pause;
    await admin.saveSettings();
    show('另一台设备暂停即时后手动刷新并保存', {
      remote: 'immediate',
      displayed,
      saved: store.catalog().settings.pause,
    });
    const detail = page('detail');
    detail.onLoad({ id: orders[0].id, owner: '1' });
    paths.length = 0;
    await detail.load(true);
    show(
      '单次店主详情刷新',
      paths.map((path) => path.replace(orders[0].id, ':id'))
    );

    delayAdmin = true;
    const pending = admin.load(true);
    await Promise.race([ready, pending]);
    await admin.logout();
    resume();
    await pending;
    show('退出后旧响应才到达', {
      logged: admin.data.logged,
      visibleOrders: admin.data.orders.length,
      localToken: memory.has('owner-token'),
    });
    advance(86400001);
    let result;
    try {
      await api.call('/api/orders');
    } catch (error) {
      result = error.message;
    }
    const latest = await api.call('/api/orders');
    show('会话过期后顾客重新登录', {
      before: orders.length,
      firstAttempt: result,
      after: latest.length,
      ownerSees: store.admin(owner).orders.length,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    delete global.wx;
    delete global.Page;
  }
}

async function business() {
  await run('提交前调价，单位为分', ({ store, order }) => {
    const product = store.catalog().products[0];
    store.product(owner, { ...product, price: 350 });
    try {
      return { displayed: product.price * 2, recorded: order().total };
    } catch (e) {
      if (e.code !== 'QUOTE_CHANGED') throw e;
      return {
        displayed: product.price * 2,
        newTotal: e.changes[0].price * 2,
        orders: store.list(owner).length,
        reason: e.message,
      };
    }
  });
  await run('时段容量为 1，已有预约后调整时段', ({ store, order, act }) => {
    const before = store.catalog().slots[0];
    const first = order({ mode: 'scheduled', slotId: before.id, slotEnd: before.end });
    act(first.id, 'accept');
    store.settings(owner, {
      version: store.catalog().settings.version,
      slots: [{ start: '14:15', end: '15:15', capacity: 1 }],
    });
    const slot = store.catalog().slots[0];
    let next;
    try {
      next = order({
        key: 'two',
        mode: 'scheduled',
        slotId: slot.id,
        slotEnd: slot.end,
      }).deliveryLabel;
    } catch (e) {
      if (e.code !== 'SLOT_CHANGED') throw e;
      next = e.message;
    }
    return { first: first.deliveryLabel, remaining: slot.remaining, next };
  });
  await run('最后两件被占用时尝试暂停即时', ({ store, order }) => {
    for (const p of store.catalog().products)
      store.product(owner, { ...p, stock: p.id === 'a' ? 2 : 0 });
    const o = order();
    let error;
    try {
      store.settings(owner, { version: store.catalog().settings.version, pause: 'immediate' });
    } catch (e) {
      error = e.message;
    }
    const cancelled = store.action(customer, o.id, 'cancel');
    const { collectionLabel, originalDisplay, dueDisplay } = decorate(cancelled, noon);
    return {
      error,
      pauseAfterCancel: store.catalog().settings.pause,
      collectionLabel,
      originalDisplay,
      dueDisplay,
    };
  });
  await run('重复提交相同缺货操作，单位为分', ({ order, act }) => {
    const o = order();
    const accepted = act(o.id, 'accept');
    const change = { key: 'missing-1', version: accepted.version, productId: 'a', quantity: 1 };
    const a = act(o.id, 'missing', change);
    const b = act(o.id, 'missing', change);
    return { first: a.total, second: b.total, status: b.status };
  });
  await run('23 点预约次日', ({ store, order, advance }) => {
    advance(11 * 3600000);
    const slot = store.catalog().slots[0];
    const o = order({ mode: 'scheduled', slotId: slot.id, slotEnd: slot.end });
    advance(180000);
    return {
      slot: o.deliveryLabel,
      atSubmission: o.status,
      threeMinutesLater: store.list(customer)[0].status,
    };
  });
}

const bytes = (data) => Buffer.byteLength(JSON.stringify(data));
function medianMs(fn) {
  fn();
  fn();
  const times = Array.from({ length: 7 }, () => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  });
  return +times.sort((a, b) => a - b)[3].toFixed(2);
}

// 仅在独立内存库批量填充已完成的单行订单，避开逐条造数据对测量的影响。
function sample({ repo, store, order, act }, n) {
  const first = order();
  for (const action of ['accept', 'pick', 'dispatch', 'deliver']) act(first.id, action);
  act(first.id, 'collect', { amount: 400, method: 'cash', confirmed: true });
  for (let i = 2; i < 30; i++) {
    store.product(owner, {
      id: 'p' + i,
      name: '样例' + i,
      spec: '1件',
      category: '测试',
      price: 100,
      stock: 50,
    });
  }
  repo.transaction({}, (state) => {
    const original = state.orders[0];
    const events = state.audit.filter((a) => a.target === original.id);
    state.orders = [];
    state.audit = state.audit.filter((a) => a.target !== original.id);
    for (let i = 0; i < n; i++) {
      const id = randomUUID();
      const userId = randomUUID().replaceAll('-', '');
      const createdAt = noon - i * 600000;
      state.orders.push({
        ...original,
        id,
        userId,
        key: 'order-' + createdAt + '-abcdefghijk',
        createdAt,
        acceptDeadline: createdAt + 180000,
        expectedAt: createdAt + 600000,
        acceptedAt: createdAt + 6000,
        deliveredAt: createdAt + 360000,
        collectedAt: createdAt + 365000,
      });
      for (const event of events) {
        state.audit.push({
          ...event,
          id: randomUUID(),
          target: id,
          actor: event.actor === customer.id ? userId : event.actor,
          at: createdAt,
        });
      }
    }
  });
  const refresh = () => bytes(store.list(owner)) + bytes(store.admin(owner));
  const selected = repo.transaction({}, (s) => s.orders[0].id);
  const detail = () => bytes(store.detail(owner, selected));
  const tasks = () => bytes(store.tasks(owner));
  return {
    orders: n,
    detailBytes: detail(),
    tasksBytes: tasks(),
    detailMs: medianMs(detail),
    tasksMs: medianMs(tasks),
    legacyResponseMiB: +(refresh() / 1048576).toFixed(2),
    sweepMs: medianMs(() => store.sweep()),
    ledgerMs: medianMs(() => store.history(owner, { limit: 20 })),
    catalogMs: medianMs(() => store.catalog()),
    legacyRefreshMs: medianMs(refresh),
  };
}

async function main() {
  await run('页面联调', pages);
  await business();
  if (process.argv.includes('--scale')) {
    for (const n of [100, 1000, 5000]) await run('本机模拟', (state) => sample(state, n));
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
