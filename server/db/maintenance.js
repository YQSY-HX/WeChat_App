const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const {
  existsSync,
  mkdirSync,
  linkSync,
  unlinkSync,
  copyFileSync,
  constants,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync,
  readSync,
  chmodSync,
} = require('node:fs');
const { dirname, basename, join, resolve } = require('node:path');
const { checkSchema, migrateCopy, VERSION } = require('./schema');
const { orderFlags } = require('../modules/order-flags');

function paths(env = process.env, dir = join(__dirname, '..', 'data')) {
  const name = env.STORE_AUTH_MODE === 'wechat' ? 'store.wechat' : 'store';
  if (env.STORE_AUTH_MODE && !['local', 'wechat'].includes(env.STORE_AUTH_MODE))
    throw new Error('登录模式无效');
  if (env.STORE_DB)
    return { live: env.STORE_DB === ':memory:' ? env.STORE_DB : resolve(env.STORE_DB) };
  return { legacy: join(dir, name + '.sqlite'), live: join(dir, name + '.v1.sqlite') };
}

function withDB(file, readOnly, fn) {
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    return fn(db);
  } finally {
    db.close();
  }
}

function integrity(db) {
  if (
    db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
    db.prepare('PRAGMA foreign_key_check').get()
  )
    throw new Error('数据库完整性校验失败');
}

function inspect(db) {
  checkSchema(db);
  integrity(db);
  const config = JSON.parse(db.prepare('SELECT body FROM store_config WHERE id=1').get().body);
  if (!config.settings || !Array.isArray(config.settings.buildings))
    throw new Error('门店配置异常');
  const report = { version: VERSION };
  for (const table of [
    'products',
    'orders',
    'order_operations',
    'closed_submissions',
    'refunds',
    'audit',
    'media',
    'sessions',
  ]) {
    report[table] = db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  }
  Object.assign(report, {
    stock: 0,
    openOrders: 0,
    tasks: 0,
    byStatus: Object.create(null),
    timeouts: 0,
    uncollected: 0,
    collectedCents: 0,
    refundedCents: 0,
  });
  for (const row of db.prepare('SELECT body FROM products').iterate()) {
    const { stock } = JSON.parse(row.body);
    if (!Number.isSafeInteger(stock) || stock < 0) throw new Error('商品库存异常');
    report.stock += stock;
  }
  const photo = db.prepare('SELECT 1 FROM media WHERE id=? AND owner_id=?');
  for (const row of db
    .prepare('SELECT body,active,attention,deadline,capacity_start,capacity_end FROM orders')
    .iterate()) {
    const o = JSON.parse(row.body);
    const { active, attention, capacityStart, capacityEnd } = orderFlags(o);
    if (
      capacityStart !== row.capacity_start ||
      capacityEnd !== row.capacity_end ||
      (capacityEnd !== null &&
        (!Number.isSafeInteger(capacityStart) ||
          !Number.isSafeInteger(capacityEnd) ||
          capacityEnd <= capacityStart))
    )
      throw new Error('配送容量索引不一致');
    if (Number(active) !== row.active || Number(attention) !== row.attention)
      throw new Error('订单待办或账本标记不一致');
    if (o.paymentMode !== 'cod') continue;
    if (
      o.mode === 'scheduled' &&
      active &&
      (!Number.isSafeInteger(o.slotStart) ||
        o.slotStart <= 0 ||
        !Number.isSafeInteger(o.slotEnd) ||
        o.slotEnd <= o.slotStart)
    )
      throw new Error('预约时段数据异常');
    if (
      !Array.isArray(o.lines) ||
      !Array.isArray(o.aftersales) ||
      (o.status === 'awaiting_acceptance' && !Number.isSafeInteger(row.deadline))
    )
      throw new Error('订单数据不完整');
    if (!Number.isSafeInteger(o.total) || o.total < 0) throw new Error('订单金额异常');
    const group = (report.byStatus[o.status] ??= { orders: 0, totalCents: 0 });
    group.orders++;
    group.totalCents += o.total;
    report.tasks += row.attention;
    report.openOrders += row.active;
    if (o.closeReason === '3分钟未接单') report.timeouts++;
    if (o.status === 'delivered' && o.collectionStatus !== 'collected') report.uncollected++;
    if (o.collectionStatus === 'collected') {
      if (!Number.isSafeInteger(o.collectedAmount) || o.collectedAmount !== o.total)
        throw new Error('收款金额异常');
      report.collectedCents += o.collectedAmount;
    }
    for (const a of o.aftersales)
      for (const ref of a.photos || [])
        if (!ref.startsWith('media:') || !photo.get(ref.slice(6), o.userId))
          throw new Error('售后图片缺失或归属异常');
  }
  const refunds = db.prepare(`SELECT r.body, o.body AS order_body FROM refunds r
    JOIN orders o ON r.order_id=o.id ORDER BY r.order_id`);
  let orderId = null,
    refunded = 0;
  for (const row of refunds.iterate()) {
    const r = JSON.parse(row.body);
    const o = JSON.parse(row.order_body);
    if (o.paymentMode !== 'cod' || r.status === 'failed') continue;
    if (orderId !== r.orderId) {
      orderId = r.orderId;
      refunded = 0;
    }
    refunded += r.amount;
    if (
      !Number.isSafeInteger(r.amount) ||
      r.amount < 1 ||
      o.collectionStatus !== 'collected' ||
      refunded > o.collectedAmount
    )
      throw new Error('退款金额异常');
    if (r.status === 'succeeded') report.refundedCents += r.amount;
  }
  return report;
}

function status(file) {
  return withDB(file, true, (db) => {
    db.exec('BEGIN');
    try {
      return inspect(db);
    } finally {
      db.exec('ROLLBACK');
    }
  });
}
function assertUnused(target) {
  if (['', '-wal', '-shm', '-journal', '.sha256'].some((s) => existsSync(target + s)))
    throw new Error('目标文件或关联文件已存在，请指定全新路径');
}

// 在目标目录内生成独立文件，检查通过并关库后才发布。硬链接创建不能覆盖已存在的目标。
function publish(target, prepare) {
  assertUnused(target);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const temp = join(dirname(target), '.staging-' + randomUUID() + '.sqlite');
  try {
    const report = prepare(temp);
    chmodSync(temp, 0o600);
    assertUnused(target);
    linkSync(temp, target);
    return report;
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function sqliteCopy(source, temp) {
  withDB(source, true, (db) => {
    // 取得包含已提交 WAL 内容的一致性快照，禁止直接拷贝运行中的 .sqlite 主文件。
    db.prepare('VACUUM INTO ?').run(temp);
  });
}
function prepareCopy(temp, change) {
  return withDB(temp, false, (db) => {
    db.exec('PRAGMA journal_mode=DELETE');
    change(db);
    return inspect(db);
  });
}

function migrate(source, target) {
  return publish(target, (temp) => {
    sqliteCopy(source, temp);
    return prepareCopy(temp, migrateCopy);
  });
}

// 备份与恢复只操作独立快照，散列用于检测误改和损坏。
function fingerprint(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(65536);
  const fd = openSync(file, 'r');
  try {
    let count;
    while ((count = readSync(fd, buffer, 0, buffer.length, null)))
      hash.update(buffer.subarray(0, count));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}
function expectedHash(source) {
  if (['-wal', '-shm', '-journal'].some((s) => existsSync(source + s)))
    throw new Error('请使用独立备份文件');
  const hash = readFileSync(source + '.sha256', 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('备份校验文件格式错误');
  return hash;
}
function verify(source) {
  if (expectedHash(source) !== fingerprint(source)) throw new Error('备份校验失败');
  return status(source);
}
function removeSessions(db) {
  checkSchema(db);
  db.exec('PRAGMA secure_delete=ON; DELETE FROM sessions');
  // 恢复后禁止重新消费一次性授权。未完成订单需顾客重新选择。
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_outbox'").get())
    db.exec("DELETE FROM delivery_outbox WHERE state IN ('waiting','queued','sending')");
}
function restore(source, target) {
  const hash = expectedHash(source);
  return publish(target, (temp) => {
    copyFileSync(source, temp, constants.COPYFILE_EXCL);
    if (fingerprint(temp) !== hash) throw new Error('备份校验失败');
    // 旧会话可能已在备份后被注销，恢复时不能重新授权。
    return prepareCopy(temp, removeSessions);
  });
}

function backup(source, target) {
  const report = publish(target, (temp) => {
    sqliteCopy(source, temp);
    return prepareCopy(temp, removeSessions);
  });
  writeFileSync(target + '.sha256', fingerprint(target) + '\n', { mode: 0o600, flag: 'wx' });
  return report;
}

function backupName(live, daily = false, now = Date.now()) {
  const stamp = daily
    ? new Date(now + 8 * 3600000).toISOString().slice(0, 10)
    : new Date(now).toISOString().replaceAll(':', '-') + '-' + randomUUID();
  return join(dirname(live), 'backups', basename(live, '.sqlite') + '-' + stamp + '.sqlite');
}

function dailyBackup(live, now) {
  const file = backupName(live, true, now);
  if (existsSync(file)) {
    if (!existsSync(file + '.sha256') || expectedHash(file) !== fingerprint(file))
      throw new Error('当日备份校验失败，请手动执行 db:backup');
    return null;
  }
  return { file, report: backup(live, file) };
}

// 默认库只在首次启动时自动迁移。已有启动标记但文件丢失时，不能静默切回旧库。
function prepareLive({ legacy, live }) {
  if (live === ':memory:') return;
  if (existsSync(live + '.sha256')) throw new Error('不能直接启动备份库，请先使用 db:restore');
  if (existsSync(live)) return;
  assertUnused(live);
  if (existsSync(live + '.initialized')) throw new Error('已用数据库缺失，请检查路径并从备份恢复');
  if (legacy && existsSync(legacy)) return migrate(legacy, live);
  if (legacy && ['-wal', '-shm', '-journal'].some((s) => existsSync(legacy + s)))
    throw new Error('旧库主文件缺失，请先核对数据库');
}
function markLive({ live }) {
  if (live !== ':memory:' && !existsSync(live + '.initialized'))
    writeFileSync(live + '.initialized', 'v1\n', { flag: 'wx', mode: 0o600 });
}
module.exports = {
  paths,
  prepareLive,
  markLive,
  migrate,
  status,
  backup,
  backupName,
  fingerprint,
  dailyBackup,
  verify,
  restore,
};
