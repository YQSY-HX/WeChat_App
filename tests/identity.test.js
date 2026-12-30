const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Repository } = require('../server/repository');
const { Store } = require('../server/domain');
const { createServer } = require('../server');
const { wechatIdentity, fromEnvironment } = require('../server/wechat');

const ownerKey = 'local-test-not-real';
const start = Date.parse('2026-10-29T12:00:00+08:00');
const owner = { id: 'local-shop', role: 'owner' };
const payload = {
  key: 'test-order',
  items: [{ id: 'p', name: '测试纸巾', quantity: 2, price: 100, spec: '1包' }],
  mode: 'now',
  missing: 'refund_missing',
  leaveAtDoor: false,
  address: { name: '用户', phone: '13800000001', building: '1栋', room: '501' },
};

function shop(t) {
  const repo = new Repository();
  t.after(() => repo.close());
  let now = start;
  const clock = () => now;
  const store = new Store(repo, clock);
  store.product(owner, { ...payload.items[0], stock: 100, category: '日用' });
  store.settings(owner, {
    name: '测试',
    community: '测试',
    buildings: ['1栋'],
    phone: '13800000000',
    enabled: true,
    version: 0,
  });
  return {
    store,
    clock,
    advance: (ms) => {
      now += ms;
    },
  };
}

async function serve(t, fixture, wechat = null, log) {
  const server = createServer({ ...fixture, ownerKey, wechat, log });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const req = async (path, data, token) => {
    const result = await fetch(base + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + (token || '') },
      body: typeof data === 'string' ? data : JSON.stringify(data),
    });
    const value = await result.json();
    if (!result.ok) assert.equal(value.requestId, result.headers.get('x-request-id'));
    return { ...value, httpStatus: result.status };
  };
  return {
    req,
    base,
    login: (code, role = 'customer') => req('/api/wechat/session', { code, role }),
  };
}

function platform(owners = ['owner-a', 'owner-b']) {
  return wechatIdentity({
    appId: 'wx-test',
    secret: 'mock-private-value',
    ownerOpenIds: owners,
    fetchImpl: async (url) => {
      assert.equal(url.origin, 'https://api.weixin.qq.com');
      assert.equal(url.pathname, '/sns/jscode2session');
      assert.equal(url.searchParams.get('grant_type'), 'authorization_code');
      assert.equal(url.searchParams.get('appid'), 'wx-test');
      assert.equal(url.searchParams.get('secret'), 'mock-private-value');
      const code = url.searchParams.get('js_code');
      if (code === 'offline') throw new Error('private url ' + url.toString());
      const openid = {
        'buyer-1': 'customer-a',
        'buyer-2': 'customer-a',
        other: 'customer-b',
        'shop-1': 'owner-a',
        'shop-2': 'owner-b',
      }[code];
      return {
        ok: true,
        json: async () =>
          openid
            ? { openid, session_key: 'mock-secret-key' }
            : { errcode: 40029, errmsg: 'private details' },
      };
    },
  });
}

test('微信模式只认平台结果，身份跨设备和会话保持稳定，按订单归属隔离详情与历史', async (t) => {
  const fixture = shop(t);
  const { login, req } = await serve(t, fixture, platform());
  const first = await login('buyer-1');
  assert.equal(first.role, 'customer');
  assert.doesNotMatch(
    JSON.stringify(first),
    /customer-a|openid|session_key|mock-secret-key|refreshToken/
  );
  const o = await req('/api/orders', payload, first.token);
  assert.equal(o.total, 200);
  const second = await login('buyer-2');
  assert.equal(second.id, first.id);
  assert.notEqual(second.token, first.token);
  const path = '/api/orders/' + o.id;
  assert.equal((await req(path, undefined, second.token)).order.id, o.id);
  const other = await login('other');
  assert.equal((await req(path, undefined, other.token)).httpStatus, 404);
  assert.equal((await req('/api/history?before=' + o.id, undefined, other.token)).httpStatus, 404);
  assert.deepEqual((await req('/api/history', undefined, other.token)).orders, []);
  assert.equal((await req('/api/admin/tasks', undefined, first.token)).httpStatus, 403);
  assert.equal((await req('/api/admin/ledger', undefined, first.token)).httpStatus, 403);
  assert.equal((await req('/api/history?limit=51', undefined, first.token)).httpStatus, 400);
  assert.equal((await req('/api/dev/upgrade', {}, first.token)).httpStatus, 403);
  fixture.advance(86400000);
  assert.equal((await req(path, undefined, second.token)).httpStatus, 401);
  const fresh = await login('buyer-2');
  assert.equal(fresh.id, first.id);
  assert.equal((await req(path, undefined, fresh.token)).order.status, 'cancelled');
});

test('同一数据库切换模式旧令牌无效，微信店主分别授权、撤权，退出后原令牌立即失效', async (t) => {
  const fixture = shop(t);
  const local = await serve(t, fixture);
  const localOwner = await local.req('/api/dev/session', { ownerKey });
  const { login, req } = await serve(t, fixture, platform());
  const tasks = '/api/admin/tasks';
  assert.equal((await req('/api/dev/session', { ownerKey })).httpStatus, 403);
  assert.equal((await req(tasks, undefined, localOwner.token)).httpStatus, 401);
  assert.equal((await local.login('shop-1', 'owner')).httpStatus, 403);
  const denied = await req('/api/wechat/session', {
    role: 'owner',
    code: 'other',
    openid: 'owner-a',
    ownerKey,
  });
  assert.equal(denied.code, 'OWNER_NOT_ALLOWED');
  const a = await login('shop-1', 'owner');
  const b = await login('shop-2', 'owner');
  assert.notEqual(a.id, b.id);
  assert.equal((await local.req(tasks, undefined, b.token)).httpStatus, 401);
  const buyer = await login('buyer-1');
  const o = await req('/api/orders', payload, buyer.token);
  const action = '/api/orders/' + o.id + '/accept';
  const replies = await Promise.all(
    [a, b].map((s) => req(action, { version: o.version }, s.token))
  );
  assert.deepEqual(replies.map((r) => r.httpStatus).sort(), [200, 409]);
  const entries = fixture.store.admin(owner).audit.filter((e) => e.action === 'accept');
  assert.equal(entries.length, 1);
  assert.ok([a.id, b.id].includes(entries[0].actor));
  const reduced = await serve(t, fixture, platform(['owner-b']));
  assert.equal((await reduced.req(tasks, undefined, a.token)).httpStatus, 401);
  assert.equal((await reduced.req(tasks, undefined, b.token)).httpStatus, 200);
  assert.equal((await req('/api/session/logout', {}, b.token)).ok, true);
  assert.equal((await req(tasks, undefined, b.token)).httpStatus, 401);
  assert.equal((await req(tasks, undefined, a.token)).httpStatus, 200);
});

test('微信配置缺失即停止，平台错误不泄露凭证，也不新建匿名身份', async (t) => {
  assert.throws(() => fromEnvironment({ STORE_AUTH_MODE: 'wechat' }), /需配置/);
  assert.throws(() => fromEnvironment({ STORE_AUTH_MODE: 'other' }), /仅支持/);
  const { login } = await serve(t, shop(t), platform([]));
  assert.equal((await login('shop-1', 'owner')).httpStatus, 403);
  assert.equal((await login('bad')).code, 'WECHAT_CODE_INVALID');
  const unavailable = await login('offline');
  assert.equal(unavailable.httpStatus, 503);
  assert.doesNotMatch(JSON.stringify(unavailable), /private|wx-test|js_code|api.weixin|token/i);
});

test('微信客户端登录和续期均走真实页面使用的请求模块，开发口令和老令牌不参与', async (t) => {
  const fixture = shop(t);
  const { base } = await serve(t, fixture, platform());
  const memory = new Map([
    ['owner-token', 'local-key'],
    ['customer-id', 'local-id'],
  ]);
  const config = require('../miniprogram/config');
  const clientPath = require.resolve('../miniprogram/utils/client');
  const saved = { ...config };
  const oldModule = require.cache[clientPath];
  t.after(() => {
    delete global.wx;
    Object.assign(config, saved);
    delete require.cache[clientPath];
    if (oldModule) require.cache[clientPath] = oldModule;
  });
  config.authMode = 'wechat';
  config.baseUrl = base;
  delete require.cache[clientPath];
  const client = require(clientPath);
  const codes = ['buyer-1', 'buyer-2', 'shop-1'];
  global.wx = {
    getStorageSync: (k) => memory.get(k),
    setStorageSync: (k, v) => memory.set(k, v),
    removeStorageSync: (k) => memory.delete(k),
    login: ({ success }) => success({ code: codes.shift() }),
    request: async ({ url, data, method, header, success }) => {
      const result = await fetch(url, { method, headers: header, body: JSON.stringify(data) });
      success({ statusCode: result.status, data: await result.json() });
    },
  };
  assert.equal(client.ownerToken(), '');
  const id = await client.customer();
  const order = await client.call('/api/orders', 'POST', payload, id);
  fixture.advance(86400001);
  assert.equal((await client.call('/api/orders/' + order.id)).order.userId, id);
  await client.login();
  assert.equal((await client.ownerRequest('/api/admin/tasks')).orders.length, 0);
  assert.equal(memory.get('customer-id'), 'local-id');
  assert.equal(memory.get('owner-token'), 'local-key');
  assert.equal(codes.length, 0);
});

test('报错保留请求编号、业务码与调价清单，内部故障不泄露原始错误或伪造状态码', async (t) => {
  const fixture = shop(t);
  const logs = [];
  const { req } = await serve(t, fixture, null, (...items) => logs.push(items));
  for (const value of ['[1]', 'null', '{invalid'])
    assert.equal((await req('/api/dev/session', value)).code, 'INVALID_JSON');
  const oversized = await req('/api/dev/session', 'x'.repeat(66000));
  assert.equal(oversized.httpStatus, 413);
  assert.equal(oversized.code, 'TOO_LARGE');
  const session = await req('/api/dev/session', {});
  const quote = await req(
    '/api/orders',
    { ...payload, items: [{ ...payload.items[0], price: 199 }] },
    session.token
  );
  assert.equal(quote.code, 'QUOTE_CHANGED');
  assert.equal(quote.changes[0].price, 100);
  assert.equal(quote.httpStatus, 409);
  assert.equal(logs.length, 0);
  fixture.store.catalog = () => {
    throw Object.assign(new Error('private_message'), {
      code: 'INVALID_INPUT',
      status: 400,
      changes: ['private_details'],
    });
  };
  const failure = await req('/api/catalog');
  assert.equal(failure.httpStatus, 500);
  assert.equal(failure.code, 'INTERNAL_ERROR');
  assert.ok(failure.requestId);
  assert.doesNotMatch(JSON.stringify([failure, logs]), /private_/);
  assert.deepEqual(logs, [['Request failed', failure.requestId]]);
});

test('SQLite 拒绝异步事务和不可复制的结果，出错后连接仍能正确提交', (t) => {
  const repo = new Repository();
  t.after(() => repo.close());
  repo.transaction({ stock: 10 }, (s) => s.stock);
  assert.throws(
    () =>
      repo.transaction({}, (s) => {
        s.stock = 1;
        return () => true;
      }),
    { name: 'DataCloneError' }
  );
  assert.throws(
    () =>
      repo.transaction({}, async (s) => {
        s.stock = 2;
      }),
    /同步/
  );
  assert.equal(
    repo.transaction({}, (s) => s.stock),
    10
  );
  repo.transaction({}, (s) => {
    s.stock = 9;
  });
  assert.equal(
    repo.transaction({}, (s) => s.stock),
    9
  );
});

test('两个店主端分别确认值守，最后一端离线才挡住新单，重试和已接单正常', async (t) => {
  const fixture = shop(t);
  const { store, advance } = fixture;
  const { login, req } = await serve(t, fixture, platform());
  const a = await login('shop-1', 'owner'),
    b = await login('shop-2', 'owner'),
    buyer = await login('buyer-1');
  const poll = (actor) => req('/api/admin/tasks', undefined, actor.token);
  const ack = (actor, ticket) => req('/api/admin/duty', { ticket }, actor.token);
  const buy = (key, options = {}) =>
    req('/api/orders', { ...payload, key, ...options }, buyer.token);
  const config = store.settings(owner, {
    version: 1,
    requireDuty: true,
    slots: [{ start: '14:00', end: '15:00', capacity: 1 }],
  });
  const slot = store.catalog().slots[0];
  const scheduled = { mode: 'scheduled', slotId: slot.id, slotEnd: slot.end };
  assert.match(store.catalog().closed, /暂未在线/);
  assert.equal((await buy('attempt')).httpStatus, 400);
  assert.equal((await buy('attempt2', scheduled)).httpStatus, 400);
  assert.equal(store.catalog().products[0].stock, 100);
  const first = await poll(a);
  assert.match(store.catalog().closed, /暂未在线/);
  assert.equal((await ack(buyer, first.dutyTicket)).httpStatus, 403);
  assert.equal((await ack(b, first.dutyTicket)).httpStatus, 409);
  assert.equal((await ack(a, first.dutyTicket)).devices, 1);
  assert.equal((await ack(a, first.dutyTicket)).httpStatus, 409);
  const o = await buy('p1');
  assert.equal(o.httpStatus, 201);
  advance(15000);
  assert.equal((await ack(b, (await poll(b)).dutyTicket)).devices, 2);
  advance(15000);
  assert.equal((await poll(a)).dutyCount, 1);
  assert.equal(store.catalog().closed, '');
  const orders = await Promise.all(
    [a, b].map((actor) =>
      req('/api/orders/' + o.id + '/accept', { version: o.version }, actor.token)
    )
  );
  assert.deepEqual(orders.map((r) => r.httpStatus).sort(), [200, 409]);
  assert.equal((await poll(a)).orders[0].status, 'accepted');
  assert.equal((await poll(b)).orders[0].status, 'accepted');
  await req('/api/session/logout', {}, b.token);
  assert.match(store.catalog().closed, /暂未在线/);
  assert.equal((await buy('p1')).id, o.id);
  assert.equal((await buy('p2')).httpStatus, 400);
  assert.equal(store.catalog().products[0].stock, 98);
  assert.equal(
    (await req('/api/orders/' + o.id + '/pick', { version: 2 }, a.token)).status,
    'picking'
  );
  assert.equal((await ack(a, (await poll(a)).dutyTicket)).devices, 1);
  assert.equal((await buy('p3', scheduled)).httpStatus, 201);
  store.settings(owner, { version: config.version, pause: 'immediate' });
  advance(30000);
  assert.match(store.catalog().closed, /暂未在线/);
  await ack(a, (await poll(a)).dutyTicket);
  assert.equal(store.catalog().closed, '');
  assert.match(store.catalog().immediateBlocked, /不接受即时/);
  assert.equal(store.catalog().slots[0].remaining, 0);
  assert.equal(store.admin(owner).audit.filter((e) => e.action === 'accept').length, 1);
});
test('回执绑定最新待办和登录会话，延迟响应不会延长值守，重启后重新确认', async (t) => {
  const fixture = shop(t),
    { store, advance } = fixture;
  const { req } = await serve(t, fixture);
  const session = await req('/api/dev/session', { ownerKey });
  const poll = async () => (await req('/api/admin/tasks', undefined, session.token)).dutyTicket;
  const ack = (ticket) => req('/api/admin/duty', { ticket }, session.token);
  assert.equal(await poll(), undefined);
  assert.throws(() => store.settings(owner, { version: 1, requireDuty: 'yes' }), /开关/);
  store.settings(owner, { version: 1, requireDuty: true });
  const old = await poll(),
    current = await poll();
  assert.equal((await ack(old)).httpStatus, 409);
  advance(29000);
  assert.equal((await ack(current)).devices, 1);
  assert.equal(store.catalog().closed, '');
  const restarted = new Store(store.repo, fixture.clock);
  assert.match(restarted.catalog().closed, /暂未在线/);
  advance(1000);
  assert.match(store.catalog().closed, /暂未在线/);
  const late = await poll();
  advance(30000);
  assert.equal((await ack(late)).httpStatus, 409);
  assert.equal((await ack(null)).httpStatus, 409);
});

test('顾客批量进度隔离账号，不返回地址、电话和明细，店主不能代查', async (t) => {
  const fixture = shop(t);
  const { login, req } = await serve(t, fixture, platform());
  const buyer = await login('buyer-1'),
    other = await login('other'),
    boss = await login('shop-1', 'owner');
  const o = await req('/api/orders', payload, buyer.token);
  const more = await req('/api/orders', payload, other.token);
  const get = (ids, who = buyer) => req('/api/orders/progress', { ids }, who.token);
  assert.equal((await get([o.id], boss)).httpStatus, 403);
  for (const ids of [[], null, [1], Array(21).fill(o.id)])
    assert.equal((await get(ids)).httpStatus, 400);
  const result = await get([o.id, 'invalid', more.id, o.id]);
  assert.deepEqual(result.orders, [{ id: o.id, status: 'awaiting_acceptance', version: 1 }]);
  fixture.advance(180000);
  const closed = await get([o.id]);
  assert.equal(closed.orders[0].closeReason, '3分钟未接单');
  assert.equal((await req('/api/admin/tasks', undefined, boss.token)).missed, 2);
  fixture.advance(12 * 3600000);
  assert.equal((await req('/api/admin/tasks', undefined, boss.token)).missed, 0);
});

test('送达订阅仅微信模式可选，校验订单、身份和模板，重试不重复触发', async (t) => {
  const fixture = shop(t);
  const template = 'sample_delivery_template';
  const { login, req } = await serve(t, { ...fixture, deliveryTemplate: template }, platform());
  const buyer = await login('buyer-1'),
    other = await login('other'),
    boss = await login('shop-1', 'owner');
  const o = await req('/api/orders', payload, buyer.token);
  const url = '/api/orders/' + o.id;
  const register = (who, patch = {}) =>
    req(url + '/subscribe-delivery', { template, result: 'accept', ...patch }, who.token);
  assert.equal((await req(url, undefined, boss.token)).subscription, undefined);
  assert.deepEqual((await req(url, undefined, buyer.token)).subscription, {
    template,
    trial: true,
    recorded: false,
  });
  assert.equal((await register(other)).httpStatus, 404);
  assert.equal((await register(boss)).httpStatus, 403);
  assert.equal((await register(buyer, { template: 'wrong' })).httpStatus, 400);
  assert.equal((await register(buyer, { result: 'reject' })).httpStatus, 400);
  for (let i = 0; i < 2; i++) assert.equal((await register(buyer)).recorded, true);
  assert.equal((await req(url, undefined, buyer.token)).subscription.recorded, true);
  for (const [i, action] of ['accept', 'pick', 'dispatch', 'deliver'].entries()) {
    const r = await req(url + '/' + action, { version: i + 1 }, boss.token);
    assert.equal(r.httpStatus, 200);
    assert.equal(r.deliveryTrial, undefined);
  }
  assert.equal((await req(url + '/deliver', { version: 4 }, boss.token)).httpStatus, 409);
  assert.equal((await register(buyer)).httpStatus, 409);
  assert.equal((await req(url, undefined, buyer.token)).subscription, undefined);
  const events = fixture.store.admin(owner).audit;
  for (const key of ['delivery_trial_triggered', 'delivery_trial_opt_in'])
    assert.equal(events.filter((e) => e.action === key).length, 1);
  assert.throws(() => createServer({ ...fixture, deliveryTemplate: template }), /微信登录/);
  assert.throws(
    () => createServer({ ...fixture, deliveryTemplate: '!', wechat: platform() }),
    /模板/
  );
});
const { createNotice } = require('../server/notice');
const { worker, summary } = require('../server/db/outbox');
const template = 'delivery_template_1';
function messages(clock, reply = () => ({ errcode: 0 })) {
  const calls = [];
  const notice = createNotice({
    appId: 'wx-test',
    secret: 'secret-server',
    template,
    fields: ['thing2', 'time3', 'phrase4', 'character_string5'],
    key: Buffer.alloc(32, 5),
    clock,
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ url, body, redirect: options.redirect });
      if (url.endsWith('/stable_token'))
        return { ok: true, json: async () => ({ access_token: 'fake+token', expires_in: 7200 }) };
      return { ok: true, json: async () => reply() };
    },
  });
  return { notice, calls };
}
function prepareNotice(
  fixture,
  notice,
  key = 'abc1234',
  actor = { id: 'tester', role: 'customer' }
) {
  const { store } = fixture;
  const o = store.create(actor, { ...payload, key });
  store.subscribe(
    actor,
    o.id,
    { template },
    { template, result: 'accept', trial: false },
    notice.seal('mock-open-id', o.id)
  );
  return {
    id: o.id,
    deliver() {
      for (const [i, action] of ['accept', 'pick', 'dispatch', 'deliver'].entries())
        store.action(owner, o.id, action, { version: i + 1 });
    },
  };
}
test('体验版真实发送路径按本人重新核验，送达后只提交一次，店主和顾客均看不到收件标识', async (t) => {
  const fixture = shop(t);
  const { notice, calls } = messages(fixture.clock);
  const { login, req } = await serve(
    t,
    { ...fixture, notice, ops: () => ({ enabled: true }) },
    platform()
  );
  const buyer = await login('buyer-1'),
    boss = await login('shop-1', 'owner');
  const order = await req('/api/orders', payload, buyer.token);
  const path = '/api/orders/' + order.id;
  const register = (patch = {}) =>
    req(
      path + '/subscribe-delivery',
      { code: 'buyer-2', template, trial: false, result: 'accept', openid: 'ignore-me', ...patch },
      buyer.token
    );
  assert.equal((await req('/api/admin/workbench', undefined, buyer.token)).httpStatus, 403);
  assert.equal((await req('/api/admin/workbench', undefined, boss.token)).ops.enabled, true);
  assert.deepEqual((await req(path, undefined, buyer.token)).subscription, {
    template,
    trial: false,
    recorded: false,
  });
  assert.equal((await register({ code: 'other' })).httpStatus, 403);
  assert.equal((await register({ trial: true })).httpStatus, 409);
  assert.equal((await register({ result: 'reject' })).httpStatus, 409);
  assert.equal((await register({ template: 'bad' })).httpStatus, 409);
  const db = fixture.store.repo.db;
  const row = () => db.prepare('SELECT * FROM delivery_outbox').get();
  assert.equal(row(), undefined);
  for (let i = 0; i < 2; i++) assert.equal((await register()).recorded, true);
  assert.equal(row().state, 'waiting');
  assert.ok(row().recipient && !row().recipient.includes('customer-a'));
  assert.equal((await req(path, undefined, buyer.token)).subscription.recorded, true);
  const w = worker(db, notice, fixture.clock);
  await w.tick();
  assert.equal(calls.length, 0);
  for (const [i, action] of ['accept', 'pick', 'dispatch', 'deliver'].entries()) {
    const reply = await req(path + '/' + action, { version: i + 1 }, boss.token);
    assert.equal(reply.httpStatus, 200);
    assert.doesNotMatch(JSON.stringify(reply), /customer-a|recipient|openid|template/);
  }
  assert.equal((await register()).httpStatus, 409);
  assert.equal((await req(path + '/deliver', { version: 4 }, boss.token)).httpStatus, 409);
  assert.equal(row().state, 'queued');
  await Promise.all([w.tick(), w.tick(), worker(db, notice, fixture.clock).tick()]);
  await w.tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.weixin.qq.com/cgi-bin/stable_token');
  assert.equal(calls[0].body.force_refresh, false);
  assert.equal(
    calls[1].url,
    'https://api.weixin.qq.com/cgi-bin/message/subscribe/send?access_token=fake%2Btoken'
  );
  assert.equal(calls[1].redirect, 'error');
  const body = calls[1].body;
  assert.equal(body.touser, 'customer-a');
  assert.equal(body.page, 'pages/detail/index?id=' + order.id);
  assert.equal(body.miniprogram_state, 'trial');
  assert.equal(body.template_id, template);
  assert.equal(body.data.time3.value, '2026-10-29 12:00');
  assert.doesNotMatch(JSON.stringify(body), /13800000001|secret-server|1栋|501室/);
  assert.equal(row().recipient, null);
  assert.equal(row().state, 'sent');
  assert.equal(summary(db, fixture.clock()).sent, 1);
  assert.doesNotMatch(
    JSON.stringify(await req('/api/admin', undefined, boss.token)),
    /recipient|customer-a|ignore-me/
  );
});
test('订阅核验等待微信回包时已退出，不能继续登记', async (t) => {
  const f = shop(t);
  const { notice } = messages(f.clock);
  const wx = platform();
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  const confirm = wx.confirmRecipient;
  wx.confirmRecipient = async (...args) => {
    started.resolve();
    await gate.promise;
    return confirm(...args);
  };
  const { login, req } = await serve(t, { ...f, notice }, wx);
  const { token } = await login('buyer-1');
  const o = await req('/api/orders', payload, token);
  const register = req(
    '/api/orders/' + o.id + '/subscribe-delivery',
    { template, result: 'accept', trial: false, code: 'buyer-2' },
    token
  );
  await started.promise;
  try {
    assert.equal((await req('/api/session/logout', {}, token)).httpStatus, 200);
  } finally {
    gate.resolve();
  }
  assert.equal((await register).httpStatus, 401);
  assert.equal(f.store.repo.db.prepare('SELECT count(*) AS n FROM delivery_outbox').get().n, 0);
});
test('取消和超时清除订阅，订单事务回滚时一并回滚待发提醒', async (t) => {
  const f = shop(t);
  const { notice, calls } = messages(f.clock);
  const db = f.store.repo.db;
  const a = prepareNotice(f, notice, 'cancel-key');
  f.store.action({ role: 'customer', id: 'tester' }, a.id, 'cancel', { version: 1 });
  prepareNotice(f, notice, 'timeout-key');
  f.advance(180000);
  f.store.sweep();
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery_outbox').get().n, 0);
  const b = prepareNotice(f, notice, 'rollback-key');
  db.exec(
    "CREATE TRIGGER fail_delivery BEFORE INSERT ON audit WHEN json_extract(NEW.body,'$.action')='deliver' BEGIN SELECT RAISE(ABORT,'rollback'); END"
  );
  assert.throws(() => b.deliver(), /rollback/);
  assert.equal(f.store.detail(owner, b.id).order.status, 'delivering');
  assert.equal(db.prepare('SELECT state FROM delivery_outbox').get().state, 'waiting');
  await worker(db, notice, f.clock).tick();
  assert.equal(calls.length, 0);
});
test('微信拒收或回包丢失不重复推送，过期令牌重取，明确忙时仅试三次', async (t) => {
  const f = shop(t);
  const results = [40001, 0, 43101, 'timeout', -1, -1, -1];
  const { notice, calls } = messages(f.clock, () => {
    const errcode = results.shift();
    if (errcode === 'timeout') throw new Error('private token');
    return { errcode };
  });
  const db = f.store.repo.db;
  const w = worker(db, notice, f.clock);
  for (let i = 1; i <= 4; i++) {
    const o = prepareNotice(f, notice, 'send-key-' + i);
    o.deliver();
    for (let n = 0; n < 4; n++) {
      await w.tick();
      f.advance(60000);
    }
    assert.equal(f.store.detail(owner, o.id).order.status, 'delivered');
  }
  assert.equal(calls.filter((c) => c.url.endsWith('stable_token')).length, 2);
  assert.equal(calls.length, 9);
  assert.deepEqual(summary(db, f.clock()), { sent: 1, pending: 0, failed: 2, unknown: 1 });
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM delivery_outbox WHERE recipient IS NOT NULL').get().n,
    0
  );
});
test('发送进程中断后不自动重放，密文与订单不匹配时不触达微信', async (t) => {
  const f = shop(t);
  const { notice, calls } = messages(f.clock);
  const db = f.store.repo.db;
  prepareNotice(f, notice, 'stale-key').deliver();
  db.prepare("UPDATE delivery_outbox SET state='sending',due=?").run(f.clock() + 120000);
  const w = worker(db, notice, f.clock);
  await w.tick();
  f.advance(120001);
  await w.tick();
  prepareNotice(f, notice, 'wrong-id').deliver();
  db.prepare("UPDATE delivery_outbox SET recipient=? WHERE state='queued'").run(
    notice.seal('user', 'other-id')
  );
  await w.tick();
  assert.deepEqual(summary(db, f.clock()), { sent: 0, pending: 0, failed: 1, unknown: 1 });
  assert.equal(calls.length, 0);
});
test('首次取号不自动授予店主权限，只有服务端列入名单的本人可进入工作台', async (t) => {
  const f = shop(t);
  const enroll = await serve(t, { ...f, enrollOnly: true }, platform([]));
  const buyer = await enroll.login('buyer-1');
  const account = await enroll.req('/api/wechat/account', undefined, buyer.token);
  assert.match(account.id, /^wx-[a-f0-9]{64}$/);
  assert.equal(account.id, buyer.id);
  assert.equal((await enroll.login('buyer-2', 'owner')).httpStatus, 403);
  assert.equal((await enroll.req('/api/orders', payload, buyer.token)).httpStatus, 403);
  assert.equal((await enroll.req('/api/catalog')).settings.enabled, false);
  const allowed = wechatIdentity({
    appId: 'wx-test',
    secret: 'fake',
    ownerIds: [account.id],
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => ({
        openid: url.searchParams.get('js_code') === 'same' ? 'customer-a' : 'customer-b',
      }),
    }),
  });
  const next = await serve(t, f, allowed);
  assert.equal((await next.login('same', 'owner')).httpStatus, 200);
  assert.equal((await next.login('another', 'owner')).httpStatus, 403);
  assert.equal(
    (await next.req('/api/wechat/session', { code: 'another', role: 'owner', id: account.id }))
      .httpStatus,
    403
  );
});
