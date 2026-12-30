const { DatabaseSync } = require('node:sqlite');
const { mkdirSync, existsSync } = require('node:fs');
const { dirname } = require('node:path');

const { initialize, checkSchema, transaction, snapshot, importState } = require('./db/schema');
const { StoreData } = require('./db/queries');

// 所有检查和写入共用一把 SQLite 写锁，网络请求及文件操作留在事务外。
class Repository {
  constructor(path = ':memory:') {
    const fresh = path === ':memory:' || !existsSync(path);
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
      if (fresh) initialize(this.db);
      checkSchema(this.db);
      this.db.exec('PRAGMA journal_mode=WAL');
      require('./db/outbox').install(this.db);
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS orders_missed ON orders(json_extract(body,'$.closedAt')) WHERE json_extract(body,'$.closeReason')='3分钟未接单'`
      );
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  saveSession(hash, session) {
    this.db
      .prepare('INSERT INTO sessions(token_hash,body) VALUES(?,?)')
      .run(hash, JSON.stringify(session));
  }
  renewSession(hash, session) {
    this.db
      .prepare('UPDATE sessions SET body=? WHERE token_hash=?')
      .run(JSON.stringify(session), hash);
  }
  session(hash) {
    const row = this.db.prepare('SELECT body FROM sessions WHERE token_hash=?').get(hash);
    return row ? JSON.parse(row.body) : null;
  }
  revokeSession(hash) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash);
  }
  saveMedia(id, ownerId, mime, data) {
    this.db.prepare('INSERT INTO media VALUES(?,?,?,?)').run(id, ownerId, mime, data);
  }
  media(id) {
    return this.db.prepare('SELECT * FROM media WHERE id=?').get(id);
  }
  hasDue(now) {
    return !!this.db.prepare('SELECT 1 FROM orders WHERE deadline<=? LIMIT 1').get(now);
  }
  run(fn) {
    return transaction(this.db, () => {
      const data = new StoreData(this.db);
      try {
        return fn(data);
      } finally {
        data.finish();
      }
    });
  }
  // 为迁移比对、测试和旧版回放脚本保留完整快照接口。请求和定时任务走 run。
  transaction(initial, fn) {
    return transaction(this.db, () => {
      const state = snapshot(this.db);
      const before = JSON.stringify(state);
      for (const [key, value] of Object.entries(initial))
        if (!Object.hasOwn(state, key)) state[key] = structuredClone(value);
      const result = fn(state);
      if (before !== JSON.stringify(state)) {
        this.db.exec(
          'DELETE FROM order_operations; DELETE FROM closed_submissions; DELETE FROM refunds; DELETE FROM orders; DELETE FROM audit; DELETE FROM products; DELETE FROM store_config'
        );
        importState(this.db, state);
      }
      return result;
    });
  }
  close() {
    this.db.close();
  }
}
module.exports = { Repository };
