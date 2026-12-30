const outbox = require('./outbox');
const { orderValues } = require('./schema');
const { fail } = require('../errors');
function decode(row) {
  return row && JSON.parse(row.body);
}
const dueSQL = 'SELECT body FROM orders WHERE deadline<=? ORDER BY deadline,seq';
const slotSQL =
  'SELECT count(*) AS n FROM orders WHERE capacity_start>0 AND capacity_start<? AND capacity_end>? AND id IS NOT ?';
const tasksSQL = 'SELECT body FROM orders WHERE attention=1 ORDER BY seq';

// 只在一次同步事务内使用。所有写入即时可见，任一校验失败则整笔回滚。
class StoreData {
  #db;
  constructor(db) {
    this.#db = db;
  }
  finish() {
    this.#db = null;
  }
  get db() {
    if (!this.#db) throw new Error('业务事务已经结束');
    return this.#db;
  }
  get settings() {
    this.config ??= decode(this.db.prepare('SELECT body FROM store_config WHERE id=1').get());
    return this.config.settings;
  }
  saveSettings(settings) {
    this.config.settings = settings;
    this.db.prepare('UPDATE store_config SET body=? WHERE id=1').run(JSON.stringify(this.config));
  }
  get products() {
    return this.db.prepare('SELECT body FROM products ORDER BY seq').all().map(decode);
  }
  hasStock() {
    return !!this.db
      .prepare(
        "SELECT 1 FROM products WHERE json_extract(body,'$.active') AND json_extract(body,'$.stock')>0 LIMIT 1"
      )
      .get();
  }
  product(id) {
    if (typeof id !== 'string') return;
    return decode(this.db.prepare('SELECT body FROM products WHERE id=?').get(id));
  }
  saveProduct(product) {
    this.db
      .prepare(
        'INSERT INTO products(body) VALUES(?) ON CONFLICT(id) DO UPDATE SET body=excluded.body'
      )
      .run(JSON.stringify(product));
  }
  order(id) {
    if (typeof id !== 'string') return;
    return decode(this.db.prepare('SELECT body FROM orders WHERE id=?').get(id));
  }
  submitted(userId, key) {
    return decode(
      this.db.prepare('SELECT body FROM orders WHERE user_id=? AND request_key=?').get(userId, key)
    );
  }
  isClosed(marker) {
    return !!this.db.prepare('SELECT 1 FROM closed_submissions WHERE marker=?').get(marker);
  }
  closeSubmission(marker) {
    this.db
      .prepare('INSERT INTO closed_submissions(marker) VALUES(?) ON CONFLICT(marker) DO NOTHING')
      .run(marker);
  }
  operation(id, action, key) {
    return decode(
      this.db
        .prepare(
          'SELECT body FROM order_operations WHERE order_id=? AND action=? AND request_key=?'
        )
        .get(id, action, key)
    );
  }
  addOperation(id, operation) {
    this.db
      .prepare('INSERT INTO order_operations(order_id,body) VALUES(?,?)')
      .run(id, JSON.stringify(operation));
  }
  addOrder(o) {
    this.db
      .prepare(
        'INSERT INTO orders(body,active,attention,capacity_start,capacity_end) VALUES(?,?,?,?,?)'
      )
      .run(...orderValues(o));
  }
  saveOrder(o) {
    const result = this.db
      .prepare(
        'UPDATE orders SET body=?,active=?,attention=?,capacity_start=?,capacity_end=? WHERE id=?'
      )
      .run(...orderValues(o), o.id);
    if (result.changes !== 1) throw new Error('未更新订单');
    outbox.transition(this.db, o);
  }
  due(now) {
    return this.db.prepare(dueSQL).all(now).map(decode);
  }
  get tasks() {
    return this.db.prepare(tasksSQL).all().map(decode);
  }
  slotLoad(slot, exceptId = null) {
    return this.db.prepare(slotSQL).get(slot.end, slot.start, exceptId).n;
  }
  immediateLoad(through, exceptId = null) {
    return this.db
      .prepare('SELECT count(*) AS n FROM orders WHERE capacity_start<=? AND id IS NOT ?')
      .get(through, exceptId).n;
  }
  orderList(actor) {
    const rows =
      actor.role === 'owner'
        ? this.db.prepare('SELECT body FROM orders ORDER BY seq DESC').all()
        : this.db
            .prepare('SELECT body FROM orders WHERE user_id=? ORDER BY seq DESC')
            .all(actor.id);
    return rows.map(decode);
  }
  // 只使用固定条件拼接，用户参数全部绑定。游标按入库顺序，允许多笔同毫秒下单。
  page(actor, before, filter, limit) {
    const owner = actor.role === 'owner';
    const conditions = owner ? [] : ['user_id=?'];
    const args = owner ? [] : [actor.id];
    const activeCount = this.db
      .prepare('SELECT count(*) AS n FROM orders WHERE active=1' + (owner ? '' : ' AND user_id=?'))
      .get(...args).n;
    if (before) {
      const anchor = this.db.prepare('SELECT seq,user_id FROM orders WHERE id=?').get(before);
      if (!anchor || (!owner && anchor.user_id !== actor.id)) fail('请重新加载订单列表', 404);
      conditions.push('seq<?');
      args.push(anchor.seq);
    }
    if (filter !== 'all') {
      conditions.push('active=?');
      args.push(Number(filter === 'active'));
    }
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    const batch = this.db
      .prepare('SELECT body FROM orders' + where + ' ORDER BY seq DESC LIMIT ?')
      .all(...args, limit + 1)
      .map(decode);
    return { batch, activeCount };
  }
  refund(id, key) {
    return decode(
      this.db.prepare('SELECT body FROM refunds WHERE order_id=? AND request_key=?').get(id, key)
    );
  }
  refundsFor(id) {
    return this.db
      .prepare('SELECT body FROM refunds WHERE order_id=? ORDER BY seq')
      .all(id)
      .map(decode);
  }
  pageRefunds(batch) {
    if (!batch.length) return [];
    const ids = batch.map((o) => o.id);
    return this.db
      .prepare(
        'SELECT body FROM refunds WHERE order_id IN (' +
          ids.map(() => '?').join(',') +
          ') ORDER BY seq'
      )
      .all(...ids)
      .map(decode);
  }
  refundList(actor) {
    if (actor.role === 'owner') return this.refunds;
    return this.db
      .prepare(
        'SELECT r.body FROM orders o JOIN refunds r ON r.order_id=o.id WHERE o.user_id=? ORDER BY r.seq'
      )
      .all(actor.id)
      .map(decode);
  }
  get refunds() {
    return this.db.prepare('SELECT body FROM refunds ORDER BY seq').all().map(decode);
  }
  addRefund(r) {
    this.db.prepare('INSERT INTO refunds(body) VALUES(?)').run(JSON.stringify(r));
  }
  addAudit(event) {
    this.db.prepare('INSERT INTO audit(body) VALUES(?)').run(JSON.stringify(event));
  }
  todayTimeouts(now) {
    const midnight = Math.floor((now + 28800000) / 86400000) * 86400000 - 28800000;
    return this.db
      .prepare(
        `SELECT count(*) AS n FROM orders WHERE json_extract(body,'$.closeReason')='3分钟未接单' AND json_extract(body,'$.closedAt')>=? AND json_extract(body,'$.closedAt')<?`
      )
      .get(midnight, midnight + 86400000).n;
  }
  recentAudit() {
    return this.db.prepare('SELECT body FROM audit ORDER BY seq DESC LIMIT 100').all().map(decode);
  }
}
module.exports = { StoreData, dueSQL, tasksSQL, slotSQL };
