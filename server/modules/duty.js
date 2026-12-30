const { randomUUID } = require('node:crypto');
const { fail } = require('../errors');
const WINDOW = 30000;
// 仅记录当前进程的有效店主会话。用店主刚收到的待办回执确认，不信任客户端时钟。
class Duty {
  #sessions = new Map();
  count(now) {
    let count = 0;
    for (const [key, entry] of this.#sessions) {
      if (entry.expires <= now || entry.sent > now || entry.sent + WINDOW <= now)
        this.#sessions.delete(key);
      else if (entry.until > now) count++;
    }
    return count;
  }
  offer(actor, snapshot) {
    if (snapshot.requireDuty && actor.sessionKey) {
      const previous = this.#sessions.get(actor.sessionKey);
      const ticket = randomUUID();
      this.#sessions.set(actor.sessionKey, {
        ticket,
        expires: actor.expires,
        sent: snapshot.serverTime,
        until: previous?.until || 0,
      });
      snapshot.dutyTicket = ticket;
    }
    return snapshot;
  }
  confirm(actor, ticket, now) {
    const entry = this.#sessions.get(actor.sessionKey);
    if (
      !entry ||
      !ticket ||
      entry.ticket !== ticket ||
      entry.sent > now ||
      entry.sent + WINDOW <= now ||
      entry.expires <= now
    )
      fail('待办信息已过期，请重新刷新', 409);
    entry.until = entry.sent + WINDOW;
    entry.ticket = null;
    return { devices: this.count(now), serverTime: now };
  }
  clear() {
    this.#sessions.clear();
  }
  leave(actor) {
    this.#sessions.delete(actor.sessionKey);
  }
}
module.exports = { Duty };
