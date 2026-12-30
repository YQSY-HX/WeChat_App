const { DEFAULT } = require('../modules/settings');
const { isDeepStrictEqual } = require('node:util');
const { orderFlags } = require('../modules/order-flags');

const VERSION = 1;
const schema = `
  CREATE TABLE store_config(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL CHECK(json_valid(body)));
  CREATE TABLE products(
    seq INTEGER PRIMARY KEY, body TEXT NOT NULL,
    id TEXT AS (json_extract(body,'$.id')) STORED NOT NULL UNIQUE
  );
  CREATE TABLE orders(
    seq INTEGER PRIMARY KEY, body TEXT NOT NULL,
    id TEXT AS (json_extract(body,'$.id')) STORED NOT NULL UNIQUE,
    user_id TEXT AS (json_extract(body,'$.userId')) STORED NOT NULL,
    request_key TEXT AS (json_extract(body,'$.key')) STORED,
    deadline INTEGER AS (CASE WHEN json_extract(body,'$.paymentMode')='cod' AND
      json_extract(body,'$.status')='awaiting_acceptance' THEN json_extract(body,'$.acceptDeadline') END) STORED,
    capacity_start INTEGER, capacity_end INTEGER,
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    attention INTEGER NOT NULL CHECK(attention IN (0,1)),
    UNIQUE(user_id,request_key)
  );
  CREATE INDEX orders_capacity ON orders(capacity_start,capacity_end,id) WHERE capacity_start IS NOT NULL;
  CREATE INDEX orders_due ON orders(deadline) WHERE deadline IS NOT NULL;
  CREATE INDEX orders_tasks ON orders(seq) WHERE attention=1;
  CREATE INDEX orders_customer ON orders(user_id,seq);
  CREATE INDEX orders_customer_filter ON orders(user_id,active,seq);
  CREATE INDEX orders_filter ON orders(active,seq);

  CREATE TABLE order_operations(
    seq INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), body TEXT NOT NULL,
    action TEXT AS (json_extract(body,'$.action')) STORED NOT NULL,
    request_key TEXT AS (json_extract(body,'$.key')) STORED NOT NULL,
    UNIQUE(order_id,action,request_key)
  );
  CREATE TABLE closed_submissions(seq INTEGER PRIMARY KEY, marker TEXT NOT NULL UNIQUE);
  CREATE TABLE refunds(
    seq INTEGER PRIMARY KEY, body TEXT NOT NULL,
    id TEXT AS (json_extract(body,'$.id')) STORED NOT NULL UNIQUE,
    order_id TEXT AS (json_extract(body,'$.orderId')) STORED NOT NULL REFERENCES orders(id),
    request_key TEXT AS (json_extract(body,'$.key')) STORED,
    UNIQUE(order_id,request_key)
  );
  CREATE INDEX refunds_by_order ON refunds(order_id,seq);
  CREATE TABLE audit(
    seq INTEGER PRIMARY KEY, body TEXT NOT NULL,
    id TEXT AS (json_extract(body,'$.id')) STORED NOT NULL UNIQUE
  );
  CREATE INDEX audit_target ON audit(json_extract(body,'$.target'),seq);

  CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL);
  PRAGMA user_version=${VERSION};
`;

function checkSchema(db) {
  if (db.prepare('PRAGMA user_version').get().user_version !== VERSION)
    throw new Error('数据库版本不匹配，请对旧库副本执行 db:migrate');
  for (const [table, fields] of Object.entries({
    store_config: 'id,body',
    products: 'seq,id,body',
    orders: 'seq,id,body,user_id,request_key,deadline,active,attention,capacity_start,capacity_end',
    order_operations: 'seq,order_id,body,action,request_key',
    closed_submissions: 'seq,marker',
    refunds: 'seq,id,body,order_id,request_key',
    audit: 'seq,id,body',
    sessions: 'token_hash,body',
    media: 'id,owner_id,mime,data',
  }))
    db.prepare(`SELECT ${fields} FROM ${table} LIMIT 0`).all();
  if (!db.prepare('SELECT id FROM store_config WHERE id=1').get())
    throw new Error('数据库缺少门店配置');
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new TypeError('数据库事务回调必须同步完成');
    }
    // 先复制返回值，避免提交扣库存后才因复制失败而报错。
    const output = structuredClone(result);
    db.exec('COMMIT');
    return output;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function orderValues(order) {
  const { active, attention, capacityStart, capacityEnd } = orderFlags(order);
  return [JSON.stringify(order), Number(active), Number(attention), capacityStart, capacityEnd];
}

// 只供版本迁移和离线测试夹具使用。线上请求不构造整库对象。
function importState(db, state) {
  const { products, orders, refunds, audit, closedSubmissions, ...config } = state;
  if (
    !config.settings ||
    ![products, orders, refunds, audit].every(Array.isArray) ||
    (closedSubmissions !== undefined && !Array.isArray(closedSubmissions))
  )
    throw new Error('旧版门店数据不完整');
  if (closedSubmissions) config.closedSubmissions = [];
  db.prepare('INSERT INTO store_config VALUES(1,?)').run(JSON.stringify(config));
  for (const [table, values] of Object.entries({ products, audit })) {
    const insert = db.prepare(`INSERT INTO ${table}(body) VALUES(?)`);
    for (const value of values) insert.run(JSON.stringify(value));
  }
  const insertOrder = db.prepare(
    'INSERT INTO orders(body,active,attention,capacity_start,capacity_end) VALUES(?,?,?,?,?)'
  );
  const insertOp = db.prepare('INSERT INTO order_operations(order_id,body) VALUES(?,?)');
  for (const order of orders) {
    const { operations, ...o } = order;
    if (operations) o.operations = [];
    insertOrder.run(...orderValues(o));
    for (const op of operations || []) insertOp.run(o.id, JSON.stringify(op));
  }
  const insertRefund = db.prepare('INSERT INTO refunds(body) VALUES(?)');
  for (const r of refunds) insertRefund.run(JSON.stringify(r));
  const insertClosed = db.prepare('INSERT INTO closed_submissions(marker) VALUES(?)');
  for (const marker of closedSubmissions || []) insertClosed.run(marker);
}

function snapshot(db) {
  const state = JSON.parse(db.prepare('SELECT body FROM store_config WHERE id=1').get().body);
  for (const table of ['products', 'orders', 'refunds', 'audit'])
    state[table] = db
      .prepare(`SELECT body FROM ${table} ORDER BY seq`)
      .all()
      .map((row) => JSON.parse(row.body));
  const orders = new Map(state.orders.map((o) => [o.id, o]));
  for (const { order_id, body } of db
    .prepare('SELECT order_id,body FROM order_operations ORDER BY seq')
    .iterate()) {
    const o = orders.get(order_id);
    o.operations ??= [];
    o.operations.push(JSON.parse(body));
  }
  const markers = db.prepare('SELECT marker FROM closed_submissions ORDER BY seq').all();
  if (markers.length) state.closedSubmissions = markers.map((r) => r.marker);
  return state;
}

function initialize(db) {
  transaction(db, () => {
    if (db.prepare('PRAGMA user_version').get().user_version === VERSION) return;
    if (db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get())
      throw new Error('已有数据库不能直接初始化');
    db.exec(schema);
    importState(db, DEFAULT);
  });
}

// 只对未发布的副本执行。保留 sessions 和 media 两张原表，逐字段比对业务数据。
function migrateCopy(db) {
  transaction(db, () => {
    if (db.prepare('PRAGMA user_version').get().user_version !== 0)
      throw new Error('只支持迁移旧版数据库');
    const row = db.prepare('SELECT body FROM store_state WHERE id=1').get();
    if (!row) throw new Error('未找到旧版门店数据');
    const original = JSON.parse(row.body);
    db.exec(schema);
    importState(db, original);
    if (!isDeepStrictEqual(original, snapshot(db))) throw new Error('新旧数据不一致，停止迁移');
    db.exec('DROP TABLE store_state');
    checkSchema(db);
  });
}

module.exports = {
  VERSION,
  checkSchema,
  initialize,
  transaction,
  orderValues,
  migrateCopy,
  importState,
  snapshot,
};
