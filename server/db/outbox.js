// 订阅和订单同库。收件信息不会进入订单 JSON、审计快照或恢复副本。
function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_outbox(
    order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    template TEXT NOT NULL, recipient TEXT,
    state TEXT NOT NULL CHECK(state IN ('waiting','queued','sending','sent','failed','unknown')),
    attempts INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL, due INTEGER,
    delivered INTEGER, reason TEXT
  );
  CREATE INDEX IF NOT EXISTS delivery_due ON delivery_outbox(state,due);
  CREATE INDEX IF NOT EXISTS delivery_history ON delivery_outbox(updated);`);
}

function recorded(db, id, template) {
  return !!db
    .prepare("SELECT 1 FROM delivery_outbox WHERE order_id=? AND template=? AND state='waiting'")
    .get(id, template);
}
function register(db, o, template, recipient, now) {
  if (recorded(db, o.id, template)) return false;
  return !!db
    .prepare(
      `INSERT INTO delivery_outbox(order_id,template,recipient,state,updated)
    VALUES(?,?,?,'waiting',?) ON CONFLICT(order_id) DO UPDATE SET template=excluded.template,
    recipient=excluded.recipient,updated=excluded.updated WHERE state='waiting'`
    )
    .run(o.id, template, recipient, now).changes;
}
function transition(db, o) {
  if (o.status === 'cancelled') {
    db.prepare("DELETE FROM delivery_outbox WHERE order_id=? AND state='waiting'").run(o.id);
  } else if (o.status === 'delivered') {
    db.prepare(
      `UPDATE delivery_outbox SET state='queued',delivered=?,due=?,updated=?
      WHERE order_id=? AND state='waiting'`
    ).run(o.deliveredAt, o.deliveredAt, o.deliveredAt, o.id);
  }
}

// 单条写语句领取一笔任务。超过两分钟没有确定结果的任务只标记待核对。
function claim(db, now) {
  db.prepare(
    `UPDATE delivery_outbox SET state='unknown',recipient=NULL,reason='interrupted',updated=?
    WHERE state='sending' AND due<=?`
  ).run(now, now);
  return db
    .prepare(
      `UPDATE delivery_outbox SET state='sending',attempts=attempts+1,updated=?,due=?
    WHERE order_id=(SELECT order_id FROM delivery_outbox WHERE state='queued' AND due<=?
    ORDER BY due LIMIT 1) RETURNING *`
    )
    .get(now, now + 120000, now);
}
function complete(db, job, result, now) {
  const retry = result.state === 'retry' && job.attempts < 3;
  const state = retry ? 'queued' : result.state === 'retry' ? 'failed' : result.state;
  db.prepare(
    `UPDATE delivery_outbox SET state=?,updated=?,due=?,reason=?,
    recipient=CASE WHEN ?='queued' THEN recipient END
    WHERE order_id=? AND state='sending' AND attempts=?`
  ).run(
    state,
    now,
    retry ? now + job.attempts * 30000 : null,
    result.reason || null,
    state,
    job.order_id,
    job.attempts
  );
}
function summary(db, now) {
  const counts = { pending: 0, sent: 0, failed: 0, unknown: 0 };
  for (const row of db
    .prepare(
      `SELECT state,count(*) AS n FROM delivery_outbox
    WHERE updated>=? AND state IN ('sent','failed','unknown') GROUP BY state`
    )
    .all(now - 86400000))
    counts[row.state] = row.n;
  counts.pending = db
    .prepare("SELECT count(*) AS n FROM delivery_outbox WHERE state IN ('queued','sending')")
    .get().n;
  return counts;
}

function worker(db, sender, clock = Date.now) {
  let current;
  async function run() {
    const job = claim(db, clock());
    if (!job) return;
    let result;
    try {
      result = await sender.send(job);
    } catch {
      result = { state: 'unknown', reason: 'unexpected' };
    }
    complete(db, job, result, clock());
  }
  return {
    tick() {
      if (!current)
        current = run().finally(() => {
          current = null;
        });
      return current;
    },
    idle: () => current,
  };
}
module.exports = { install, recorded, register, transition, worker, summary };
