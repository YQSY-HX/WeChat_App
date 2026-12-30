const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join, resolve, basename, sep } = require('node:path');
const { tmpdir } = require('node:os');
const { Repository } = require('../server/repository');
const { Store } = require('../server/domain');
test('SQLite重启保留订单、会话及售后图片', () => {
  const dir = mkdtempSync(join(tmpdir(), 'store-test-'));
  let repo;
  try {
    const file = join(dir, 'store.sqlite');
    repo = new Repository(file);
    const store = new Store(repo, () => Date.parse('2026-10-29T12:00:00+08:00'));
    const owner = { id: 'owner', role: 'owner' };
    store.product(owner, {
      id: 'a',
      name: '持久化测试',
      spec: '1件',
      category: '测试',
      price: 100,
      stock: 1,
    });
    store.settings(owner, {
      version: 0,
      name: '测试店',
      phone: '13800000000',
      community: '测试小区',
      buildings: ['1栋'],
      enabled: true,
      open: '00:00',
      close: '23:59',
    });
    const order = store.create(
      { id: 'u', role: 'customer' },
      {
        key: 'persist',
        mode: 'now',
        items: [{ id: 'a', quantity: 1, price: 100, spec: '1件', name: '持久化测试' }],
        address: { name: '测试', phone: '13800000001', building: '1栋', room: '101' },
        missing: 'refund_missing',
        leaveAtDoor: false,
      }
    );
    repo.saveSession('hash', { id: 'u', role: 'customer', expires: 9999999999999 });
    repo.saveMedia('photo', 'u', 'image/png', 'base64');
    repo.close();
    repo = new Repository(file);
    const restored = new Store(repo, () => Date.parse('2026-10-29T12:00:30+08:00'));
    const customer = { id: 'u', role: 'customer' };
    assert.equal(restored.catalog().products[0].name, '持久化测试');
    assert.equal(restored.list(customer)[0].id, order.id);
    assert.equal(repo.session('hash').id, 'u');
    assert.equal(repo.media('photo').owner_id, 'u');
    assert.equal(restored.resolveSubmission(customer, 'persist').order.id, order.id);
    const accepted = restored.action(owner, order.id, 'accept');
    const missing = { key: 'test-missing', version: accepted.version, productId: 'a', quantity: 1 };
    restored.action(owner, order.id, 'missing', missing);
    repo.close();
    repo = new Repository(file);
    const reopened = new Store(repo);
    assert.equal(reopened.resolveOperation(owner, order.id, 'missing', missing.key).applied, true);
    assert.equal(reopened.action(owner, order.id, 'missing', missing).status, 'cancelled');
    assert.equal(reopened.admin(owner).audit.filter((a) => a.action === 'missing').length, 1);
    assert.equal(reopened.catalog().products[0].stock, 0);
  } finally {
    if (repo) repo.close();
    const target = resolve(dir);
    if (!target.startsWith(resolve(tmpdir()) + sep) || !basename(target).startsWith('store-test-'))
      throw new Error('拒绝清理非测试临时目录');
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
