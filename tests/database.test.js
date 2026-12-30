const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, sep, basename } = require('node:path');
const { Worker } = require('node:worker_threads');
const { Repository } = require('../server/repository');
const { Store, DEFAULT } = require('../server/domain');
const { dueSQL, tasksSQL, slotSQL } = require('../server/db/queries');
const {
  paths,
  prepareLive,
  markLive,
  migrate,
  status,
  backup,
  verify,
  restore,
  dailyBackup,
} = require('../server/db/maintenance');
const { snapshot } = require('../server/db/schema');
const media = require('../server/media');

const now = Date.parse('2026-10-29T12:00:00+08:00');
const owner = { id: 'shop', role: 'owner' },
  customer = { id: 'buyer', role: 'customer' };
const body = {
  key: 'purchase',
  mode: 'now',
  missing: 'refund_missing',
  leaveAtDoor: false,
  items: [{ id: 'p', price: 200, name: '纸巾', spec: '1包', quantity: 1 }],
  address: { name: '测试', phone: '13800000001', building: '1栋', room: '201' },
};
function tempDir(t, close = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'shop-db-test-'));
  t.after(() => {
    close();
    const target = resolve(dir);
    if (
      !target.startsWith(resolve(tmpdir()) + sep) ||
      !basename(target).startsWith('shop-db-test-')
    )
      throw new Error('临时目录错误');
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return dir;
}
function setup(t, stock = 5) {
  let repo;
  const dir = tempDir(t, () => repo?.close());
  const file = join(dir, 'live.sqlite');
  repo = new Repository(file);
  const store = new Store(repo, () => now);
  store.product(owner, { ...body.items[0], stock, category: '日用' });
  store.settings(owner, {
    version: 0,
    name: '小店',
    community: '小区',
    phone: '13800000000',
    buildings: ['1栋'],
    enabled: true,
    slots: [{ start: '14:00', end: '15:00', capacity: 1 }],
  });
  return { store, file, repo, dir };
}

function example(store, repo) {
  const id = store.create(customer, body).id;
  for (const a of ['accept', 'pick', 'dispatch', 'deliver']) store.action(owner, id, a);
  const collected = store.action(owner, id, 'collect', {
    confirmed: true,
    method: 'cash',
    amount: 200,
  });
  const refund = {
    key: 'refund-1',
    amount: 75,
    confirmed: true,
    version: collected.version,
    reason: '破损',
  };
  store.action(owner, id, 'refund', refund);
  store.resolveOperation(owner, id, 'refund', 'abandoned');
  store.resolveSubmission(customer, 'closed');
  const base64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kF4kAAAAASUVORK5CYII=';
  const photo = media.upload(repo, customer, { mime: 'image/png', base64 }).id;
  store.action(customer, id, 'aftersale', { photos: [photo], reason: '破损', productIds: ['p'] });
  repo.saveSession('old', { id: 'shop', role: 'owner', expires: now + 86400000 });
  return { id, refund, photo, base64 };
}

function oldDatabase(file, state) {
  const db = new DatabaseSync(file);
  db.exec(
    'PRAGMA journal_mode=WAL; CREATE TABLE store_state(id INTEGER PRIMARY KEY,body TEXT); CREATE TABLE sessions(token_hash TEXT PRIMARY KEY,body TEXT NOT NULL); CREATE TABLE media(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,mime TEXT NOT NULL,data TEXT NOT NULL)'
  );
  db.prepare('INSERT INTO store_state VALUES(1,?)').run(JSON.stringify(state));
  return db;
}
test('旧版 WAL 中的订单、操作记录、已关闭提交、会话和图片只迁移一次', (t) => {
  const { dir, store, repo } = setup(t);
  const { photo, id, base64, refund } = example(store, repo);
  const original = snapshot(repo.db);
  const files = paths({}, dir);
  const old = oldDatabase(files.legacy, original);
  try {
    old.prepare('INSERT INTO sessions VALUES(?,?)').run('old', JSON.stringify(repo.session('old')));
    old
      .prepare('INSERT INTO media VALUES(?,?,?,?)')
      .run(photo.slice(6), customer.id, 'image/png', base64);
    const report = prepareLive(files);
    assert.equal(report.orders, 1);
    assert.equal(report.order_operations, 2);
    assert.equal(report.closed_submissions, 1);
    assert.equal(report.collectedCents, 200);
    assert.equal(report.refundedCents, 75);
    assert.equal(report.tasks, 1);
    assert.equal(report.openOrders, 0);
    assert.equal(old.prepare('PRAGMA user_version').get().user_version, 0);
    assert.deepEqual(JSON.parse(old.prepare('SELECT body FROM store_state').get().body), original);
  } finally {
    old.close();
  }
  const migrated = new Repository(files.live);
  try {
    markLive(files);
    assert.deepEqual(snapshot(migrated.db), original);
    assert.deepEqual(migrated.session('old'), repo.session('old'));
    assert.equal(media.read(migrated, customer, photo.slice(6)).base64, base64);
    const reopened = new Store(migrated, () => now);
    assert.equal(reopened.create(customer, body).id, id);
    assert.equal(reopened.action(owner, id, 'refund', refund).refunds.length, 1);
    assert.throws(() => reopened.create(customer, { ...body, key: 'closed' }), { code: 'CLOSED' });
    assert.throws(() => reopened.action(owner, id, 'refund', { ...refund, key: 'abandoned' }), {
      code: 'CLOSED',
    });
    reopened.create(customer, { ...body, key: 'second' });
    assert.equal(prepareLive(files), undefined);
    assert.equal(status(files.live).orders, 2);
    assert.throws(() => migrate(files.legacy, files.live), /已存在/);
  } finally {
    migrated.close();
  }
});

test('拒绝冲突的旧数据、错误版本、缺失的新库和有残留日志的目标', (t) => {
  const dir = tempDir(t);
  const files = paths({}, dir);
  const old = oldDatabase(files.legacy, { ...DEFAULT, products: [{ id: 'bad' }, { id: 'bad' }] });
  old.close();
  assert.throws(() => prepareLive(files), /UNIQUE/);
  assert.equal(existsSync(files.live), false);
  assert.throws(() => new Repository(files.legacy), /版本/);
  markLive(files);
  assert.throws(() => prepareLive(files), /缺失/);
  const other = paths({ STORE_AUTH_MODE: 'wechat' }, dir);
  assert.notEqual(other.live, files.live);
  writeFileSync(other.live + '-wal', 'unrelated');
  assert.throws(() => prepareLive(other), /已存在/);
  const future = new DatabaseSync(other.legacy);
  future.exec('PRAGMA user_version=10');
  future.close();
  assert.throws(() => new Repository(other.legacy), /版本/);
  assert.throws(() => migrate(other.legacy, join(dir, 'new.sqlite')), /旧版/);
});

test('运行中备份可以独立恢复完整业务，注销的店主凭证不复活', (t) => {
  const { dir, store, repo, file } = setup(t);
  const { id, photo, base64, refund } = example(store, repo);
  const original = snapshot(repo.db);
  const saved = join(dir, 'backup.sqlite'),
    restored = join(dir, 'restored.sqlite');
  const report = backup(file, saved);
  assert.equal(report.sessions, 0);
  assert.deepEqual(verify(saved), report);
  assert.equal(repo.session('old').role, 'owner');
  repo.revokeSession('old');
  store.create(customer, { ...body, key: 'newer' });
  assert.throws(() => restore(saved, file), /已存在/);
  assert.deepEqual(restore(saved, restored), report);
  assert.deepEqual(verify(saved), report);
  assert.equal(status(file).orders, 2);
  const db = new Repository(restored);
  try {
    assert.deepEqual(snapshot(db.db), original);
    assert.equal(db.session('old'), null);
    assert.equal(media.read(db, customer, photo.slice(6)).base64, base64);
    const copy = new Store(db, () => now);
    assert.equal(copy.action(owner, id, 'refund', refund).refunds.length, 1);
    assert.equal(copy.history(customer, { filter: 'closed' }).orders[0].id, id);
    assert.equal(copy.tasks(owner).orders[0].id, id);
  } finally {
    db.close();
  }
});

test('每日备份按北京时间去重，拒绝损坏、丢失校验或覆盖现有文件', (t) => {
  const { dir, file } = setup(t);
  const saved = dailyBackup(file, now);
  assert.equal(dailyBackup(file, now + 3600000), null);
  assert.throws(() => prepareLive({ live: saved.file }), /备份库/);
  const next = dailyBackup(file, now + 12 * 3600000);
  assert.notEqual(saved.file, next.file);
  assert.throws(() => backup(file, saved.file), /已存在/);
  const damaged = join(dir, 'bad.sqlite');
  copyFileSync(saved.file, damaged);
  assert.throws(() => verify(damaged), /ENOENT/);
  copyFileSync(saved.file + '.sha256', damaged + '.sha256');
  const data = readFileSync(damaged);
  data[data.length - 1] ^= 1;
  writeFileSync(damaged, data);
  const target = join(dir, 'target.sqlite');
  assert.throws(() => verify(damaged), /校验失败/);
  assert.throws(() => restore(damaged, target), /校验失败/);
  assert.equal(existsSync(target), false);
  writeFileSync(next.file, data);
  assert.throws(() => dailyBackup(file, now + 12 * 3600000), /校验失败/);
});

test('备份核对业务关联，售后图片丢失、待办标志不一致都不能通过', (t) => {
  const { dir, file, store, repo } = setup(t);
  example(store, repo);
  repo.db.exec('UPDATE orders SET attention=0');
  assert.throws(() => status(file), /待办/);
  repo.db.exec('UPDATE orders SET attention=1; DELETE FROM media');
  const target = join(dir, 'snapshot.sqlite');
  assert.throws(() => backup(file, target), /图片/);
  assert.equal(existsSync(target), false);
});

test('索引定位到期订单和待办，重复扫单只回补一次，同一事务可用释放的容量', (t) => {
  const { file, store, repo } = setup(t, 1);
  const plan = (sql) =>
    repo.db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all()
      .map((row) => row.detail)
      .join(' ');
  assert.match(plan(slotSQL), /orders_capacity/);
  assert.match(plan(dueSQL), /orders_due/);
  assert.match(plan(tasksSQL), /orders_tasks/);
  const o = store.create(customer, body);
  const next = new Store(repo, () => now + 180000);
  next.create(customer, { ...body, key: 'later' });
  assert.equal(next.detail(owner, o.id).order.status, 'cancelled');
  assert.equal(next.tasks(owner).orders.length, 1);
  assert.equal(status(file).timeouts, 1);
  assert.equal(status(file).stock, 0);
  assert.equal(next.admin(owner).audit.filter((e) => e.action === 'order_closed').length, 1);
});

test('模拟写入最后一步失败，库存、订单、幂等标识和审计全部回滚', (t) => {
  const { repo, store } = setup(t);
  const sql =
    "CREATE TRIGGER fail_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit_failed'); END";
  const original = snapshot(repo.db);
  repo.db.exec(sql);
  assert.throws(() => store.create(customer, body), /audit_failed/);
  assert.deepEqual(snapshot(repo.db), original);
  repo.db.exec('DROP TRIGGER fail_audit');
  const id = store.create(customer, body).id;
  const accepted = store.action(owner, id, 'accept');
  const before = snapshot(repo.db);
  repo.db.exec(sql);
  const missing = { productId: 'p', quantity: 1, key: 'm', version: accepted.version };
  assert.throws(() => store.action(owner, id, 'missing', missing), /audit_failed/);
  assert.deepEqual(snapshot(repo.db), before);
  repo.db.exec('DROP TRIGGER fail_audit');
  assert.equal(store.action(owner, id, 'missing', missing).status, 'cancelled');
});

async function race(file, requests) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const workers = requests.map(
    (request) =>
      new Worker(join(__dirname, 'fixtures', 'order-worker.js'), {
        workerData: { gate, file, now, request },
      })
  );
  try {
    const results = await Promise.all(
      workers.map(
        (worker) =>
          new Promise((resolve, reject) => {
            worker.on('error', reject);
            worker.on('message', resolve);
            worker.on('exit', (code) => reject(new Error('并发测试线程提前退出 ' + code)));
          })
      )
    );
    return results;
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}
for (const scenario of ['最后一件库存', '最后一个预约名额', '同一笔请求重试']) {
  test('两个线程独立连接同一个 SQLite 库，同时争抢' + scenario, async (t) => {
    const { store, file } = setup(t, scenario === '最后一件库存' ? 1 : 5);
    const slot = store.catalog().slots[0];
    const purchase =
      scenario === '最后一个预约名额'
        ? { ...body, mode: 'scheduled', slotId: slot.id, slotEnd: slot.end }
        : body;
    const retry = scenario === '同一笔请求重试';
    const results = await race(file, [
      { actor: customer, body: purchase },
      { actor: retry ? customer : { ...customer, id: 'buyer-2' }, body: purchase },
    ]);
    assert.equal(results.filter((x) => x.id).length, retry ? 2 : 1);
    if (retry) assert.equal(results[0].id, results[1].id);
    else if (purchase.mode === 'scheduled')
      assert.equal(results.find((x) => x.error).error, 'SLOT_CHANGED');
    else assert.match(results.find((x) => x.error).message, /库存|可售/);
    assert.equal(status(file).orders, 1);
    assert.equal(status(file).stock, scenario === '最后一件库存' ? 0 : 4);
    assert.equal(store.admin(owner).audit.filter((e) => e.action === 'order_created').length, 1);
    if (purchase.mode === 'scheduled') assert.equal(store.catalog().slots[0].remaining, 0);
  });
}
test('顾客取消与店主超时扫描竞争，库存和预约容量仅释放一次', async (t) => {
  const { store, file } = setup(t, 1);
  const slot = store.catalog().slots[0];
  const order = store.create(customer, {
    ...body,
    mode: 'scheduled',
    slotId: slot.id,
    slotEnd: slot.end,
  });
  assert.equal(store.catalog().slots[0].remaining, 0);
  const results = await race(file, [
    { actor: customer, cancel: order.id, at: order.acceptDeadline - 1 },
    { sweep: true, at: order.acceptDeadline },
  ]);
  assert.equal(results[1].swept, true);
  assert.ok(results[0].status === 'cancelled' || results[0].error === 'INVALID_INPUT');
  assert.equal(store.detail(owner, order.id).order.status, 'cancelled');
  assert.equal(status(file).stock, 1);
  assert.equal(store.catalog().slots[0].remaining, 1);
  assert.equal(store.admin(owner).audit.filter((e) => e.action === 'order_closed').length, 1);
});
test('异步业务回调被拒绝，延迟到回滚之后的操作也不能落库', async (t) => {
  const { repo, file } = setup(t);
  let lateError;
  assert.throws(
    () =>
      repo.run(async (data) => {
        data.closeSubmission('first');
        await Promise.resolve();
        try {
          data.closeSubmission('late');
        } catch (e) {
          lateError = e;
        }
      }),
    /同步/
  );
  await Promise.resolve();
  assert.match(lateError.message, /已经结束/);
  assert.equal(status(file).closed_submissions, 0);
});
test('备份只看到已提交的状态，未提交的库存和订单不会混入副本', (t) => {
  const { repo, file, dir, store } = setup(t);
  const o = store.create(customer, body);
  const before = status(file);
  const saved = join(dir, 'during-write.sqlite');
  assert.throws(
    () =>
      repo.run((data) => {
        const p = data.product('p');
        p.stock += 1;
        data.saveProduct(p);
        data.saveOrder({ ...data.order(o.id), status: 'cancelled' });
        backup(file, saved);
        throw new Error('放弃本次变更');
      }),
    /放弃本次变更/
  );
  assert.deepEqual(verify(saved), before);
  assert.deepEqual(status(file), before);
});
