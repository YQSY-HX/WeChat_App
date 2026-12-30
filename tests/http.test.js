const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Repository } = require('../server/repository');
const { Store } = require('../server/domain');
const { createServer } = require('../server');
test('HTTP联调：登录鉴权、配置商品、当面付款履约、售后图片、退款与账号隔离', async (t) => {
  const repo = new Repository();
  const store = new Store(repo, () => Date.parse('2026-10-29T12:00:00+08:00'));
  const server = createServer({ store, ownerKey: 'test-only-owner-key' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    repo.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function req(path, method = 'GET', data, token) {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || ''}` },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: res.status, data: await res.json() };
  }
  assert.equal((await req('/api/admin')).status, 401);
  assert.equal((await req('/api/dev/session', 'POST', { ownerKey: 'wrong' })).status, 403);
  const owner = (await req('/api/dev/session', 'POST', { ownerKey: 'test-only-owner-key' })).data
    .token;
  const customer = (await req('/api/dev/session', 'POST', {})).data.token;
  const other = (await req('/api/dev/session', 'POST', {})).data.token;
  assert.equal((await req('/api/admin', 'GET', null, customer)).status, 403);
  await req(
    '/api/admin/products',
    'POST',
    { id: 'p', name: '测试商品', spec: '1瓶', category: '测试', price: 200, stock: 10 },
    owner
  );
  await req(
    '/api/admin/settings',
    'PUT',
    {
      version: 0,
      name: '测试店',
      phone: '13800000000',
      community: '测试小区',
      buildings: ['1栋'],
      enabled: true,
    },
    owner
  );
  const order = (
    await req(
      '/api/orders',
      'POST',
      {
        key: 'http-test',
        mode: 'now',
        items: [{ id: 'p', quantity: 1, name: '测试商品', price: 200, spec: '1瓶' }],
        address: { name: '测试', phone: '13800000001', building: '1栋', room: '101' },
        missing: 'refund_missing',
        leaveAtDoor: false,
      },
      customer
    )
  ).data;
  assert.equal(order.total, 200);
  assert.equal((await req(`/api/orders/${order.id}/cancel`, 'POST', {}, other)).status, 404);
  assert.equal((await req(`/api/orders/${order.id}/accept`, 'POST', {}, customer)).status, 403);
  assert.equal((await req(`/api/orders/${order.id}/dev-pay`, 'POST', {}, customer)).status, 403);
  for (const action of ['accept', 'pick', 'dispatch', 'deliver'])
    assert.equal((await req(`/api/orders/${order.id}/${action}`, 'POST', {}, owner)).status, 200);
  await req(
    `/api/orders/${order.id}/collect`,
    'POST',
    { amount: 200, method: 'cash', confirmed: true },
    owner
  );
  const image = (
    await req(
      '/api/media',
      'POST',
      {
        mime: 'image/png',
        base64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=',
      },
      customer
    )
  ).data.id;
  assert.ok(image.startsWith('media:'));
  assert.equal((await req(`/api/media/${image.slice(6)}`, 'GET', null, other)).status, 404);
  assert.equal((await req(`/api/media/${image.slice(6)}`, 'GET', null, owner)).status, 200);
  const aftersale = await req(
    `/api/orders/${order.id}/aftersale`,
    'POST',
    { productIds: ['p'], reason: '测试售后', photos: [image] },
    customer
  );
  assert.equal(aftersale.status, 200);
  const refunded = await req(
    `/api/orders/${order.id}/refund`,
    'POST',
    {
      version: aftersale.data.version,
      amount: 200,
      reason: '线下已退还',
      key: 'offline-refund',
      confirmed: true,
    },
    owner
  );
  assert.equal(
    (
      await req(
        `/api/orders/${order.id}/refund`,
        'POST',
        {
          version: refunded.data.version,
          amount: 1,
          reason: '重复退款',
          key: 'another-refund',
          confirmed: true,
        },
        owner
      )
    ).status,
    400
  );
  const admin = (await req('/api/admin', 'GET', null, owner)).data;
  assert.equal(admin.refunds[0].status, 'succeeded');
  assert.equal(admin.refunds[0].mode, 'offline');
  assert.equal(
    (
      await req(
        `/api/admin/refunds/${admin.refunds[0].id}/dev-result`,
        'POST',
        { success: true },
        owner
      )
    ).status,
    410
  );
  assert.equal(
    (await req('/api/orders', 'GET', null, customer)).data[0].refunds[0].status,
    'succeeded'
  );
  assert.equal((await req('/api/orders', 'GET', null, other)).data.length, 0);
});
