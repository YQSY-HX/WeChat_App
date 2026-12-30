const { ownerToken, ownerRequest } = require('./client');
const { deadlineLabel, money } = require('./order-view');
const { message } = require('./errors');

let session = '',
  seen = new Set(),
  failures = {};
function trackSession(token) {
  if (session === token) return;
  reset();
  session = token;
}
function record(page, token, kind) {
  if (!token || token !== ownerToken() || token !== session) return;
  failures[kind] = (failures[kind] || 0) + 1;
  if (page.applyTasks && !page.hidden && !page.disposed)
    page.setData({ watchFailures: { ...failures } });
}
// 提醒设备能力可能同步抛错，也可能稍后回调失败。不要因此把成功拉取的待办判为失效。
function notify(page, token, method, kind, options = {}) {
  let recorded = false;
  const fail = () => {
    if (!recorded) record(page, token, kind);
    recorded = true;
  };
  try {
    if (typeof wx[method] !== 'function') return fail();
    wx[method]({ ...options, fail });
  } catch {
    fail();
  }
}
function reset() {
  session = '';
  seen = new Set();
  failures = {};
}
function priority(o) {
  if (o.status === 'awaiting_acceptance') return 0;
  if (o.cancelRequested || o.status === 'delivery_failed') return 1;
  if (o.prepare) return 2;
  if (o.uncollected || o.afterSale) return 4;
  return 3;
}
function taskCards(snapshot, now) {
  return snapshot.orders
    .map((o) => ({
      ...o,
      amount: money(o.amount),
      shortId: o.id.slice(-8).toUpperCase(),
      urgent: o.status === 'awaiting_acceptance' && o.acceptDeadline - now <= 60000,
      deadlineLabel: o.status === 'awaiting_acceptance' ? deadlineLabel(o.acceptDeadline, now) : '',
      prepare:
        o.mode === 'scheduled' &&
        o.status === 'accepted' &&
        o.slotStart - now <= snapshot.prepareMinutes * 60000,
      overdue: o.expectedAt < now && !['delivered', 'delivery_failed'].includes(o.status),
    }))
    .sort(
      (a, b) =>
        priority(a) - priority(b) ||
        (a.status === 'awaiting_acceptance'
          ? a.acceptDeadline - b.acceptDeadline
          : (a.slotStart || a.createdAt) - (b.slotStart || b.createdAt))
    );
}
function validate(snapshot) {
  if (
    !snapshot ||
    !Array.isArray(snapshot.orders) ||
    !Number.isFinite(snapshot.serverTime) ||
    !Number.isInteger(snapshot.prepareMinutes) ||
    !Number.isInteger(snapshot.immediateLoad) ||
    (snapshot.requireDuty && typeof snapshot.dutyTicket !== 'string') ||
    snapshot.orders.some(
      (o) =>
        !o ||
        typeof o.id !== 'string' ||
        !o.id ||
        typeof o.status !== 'string' ||
        !Number.isInteger(o.version) ||
        !Number.isInteger(o.amount) ||
        (o.status === 'awaiting_acceptance' && !Number.isFinite(o.acceptDeadline))
    )
  )
    throw new Error('未能确认待办状态，请重新刷新');
}
async function apply(page, snapshot) {
  validate(snapshot);
  const token = ownerToken();
  if (!token || page.hidden || page.disposed || page.data.offline) return;
  trackSession(token);
  const orders = taskCards(snapshot, snapshot.serverTime);
  const waiting = orders.filter((o) => o.status === 'awaiting_acceptance');
  // 每一阶段只提示一次。断线回来只播当前最紧迫的提示。
  const notices = [
    ...waiting.map(
      (o) =>
        (o.acceptDeadline - snapshot.serverTime <= 20000
          ? 'last:'
          : o.urgent
            ? 'urgent:'
            : 'order:') + o.id
    ),
    ...orders.filter((o) => o.cancelRequested).map((o) => 'cancel:' + o.id),
    ...orders.filter((o) => o.prepare).map((o) => 'prepare:' + o.id + ':' + o.slotStart),
  ];
  const fresh = notices.find((id) => !seen.has(id));
  seen = new Set(notices);
  page.taskSnapshot = page.applyTasks ? snapshot : null;
  page.taskSyncAt = Date.now();
  page.setData({
    count: waiting.length,
    taskError: '',
    urgentCount: waiting.filter((o) => o.urgent).length,
    ...(page.applyTasks
      ? {
          orders,
          load: snapshot.immediateLoad,
          watchFailures: { ...failures },
          missed: snapshot.missed || 0,
          dutyCount: snapshot.dutyCount || 0,
          dutyEnabled: !!snapshot.requireDuty,
        }
      : {}),
  });
  if (page.applyTasks) page.applyTasks(snapshot);
  if (fresh) {
    notify(page, token, 'vibrateLong', 'vibrate');
    notify(page, token, 'showToast', 'toast', {
      title: {
        order: '有待接订单，请及时接单',
        urgent: '待接订单剩余 1 分钟内',
        last: '待接订单剩余 20 秒内',
        cancel: '有顾客申请取消，请处理',
        prepare: '预约订单已到准备时间',
      }[fresh.split(':')[0]],
      icon: 'none',
      duration: 3000,
    });
  }
  if (snapshot.requireDuty) {
    if (!snapshot.dutyTicket) throw new Error('未收到值守凭证，请刷新');
    const pending = {};
    page.dutyRequest = pending;
    try {
      const result = await ownerRequest('/api/admin/duty', 'POST', { ticket: snapshot.dutyTicket });
      if (page.dutyRequest !== pending || token !== ownerToken() || page.hidden || page.disposed)
        return;
      if (!Number.isInteger(result.devices) || result.devices < 1)
        throw new Error('值守状态未确认');
      if (page.applyTasks) page.setData({ dutyCount: result.devices });
    } catch (e) {
      if (!ownerToken() && page.dutyRequest === pending) {
        stop(page);
        reset();
        page.setData({ count: 0, taskError: '' });
        if (page.ownerExpired) page.ownerExpired();
        return;
      }
      if (page.dutyRequest === pending && token === ownerToken() && !page.hidden && !page.disposed)
        page.setData({ taskError: '值守未确认，正在重试。' + message(e), dutyCount: 0 });
    }
  }
}
function tick(page) {
  if (!page.taskSnapshot || !page.applyTasks) return;
  const now = page.taskSnapshot.serverTime + Math.max(0, Date.now() - page.taskSyncAt);
  const patch = {};
  page.data.orders.forEach((o, i) => {
    if (o.status === 'awaiting_acceptance')
      patch['orders[' + i + '].deadlineLabel'] = deadlineLabel(o.acceptDeadline, now);
  });
  if (Object.keys(patch).length) page.setData(patch);
}
async function poll(page) {
  const token = ownerToken();
  if (page.disposed || page.hidden || page.data.offline) return;
  if (!token) {
    stop(page);
    reset();
    page.setData({ count: 0, taskError: '' });
    if (page.ownerExpired && (page.owner || page.data.logged)) page.ownerExpired();
    return;
  }
  if (page.checkingTasks || page.data.busy || (page.applyTasks && page.fetching)) return;
  // 首次加载失败时不能用局部待办续期，先恢复可操作的完整工作台。
  if (page.applyTasks && !page.data.logged) return page.load();
  trackSession(token);
  const request = {};
  page.checkingTasks = request;
  // 待办与单笔详情独立读取。只有写入、工作台整页加载或离开页面时废弃在途待办。
  try {
    const snapshot = await ownerRequest('/api/admin/tasks');
    if (page.checkingTasks !== request || ownerToken() !== token) return;
    await apply(page, snapshot);
  } catch (e) {
    if (page.checkingTasks !== request) return;
    if (!ownerToken()) {
      reset();
      stop(page);
      page.setData({ count: 0, taskError: '' });
      if (page.ownerExpired) page.ownerExpired();
    } else if (token === ownerToken()) {
      record(page, token, 'poll');
      page.setData({ taskError: message(e) });
    }
  } finally {
    if (page.checkingTasks === request) page.checkingTasks = null;
  }
}
function invalidate(page) {
  page.dutyRequest = null;
  page.checkingTasks = null;
}
function stop(page) {
  clearInterval(page.taskTimer);
  invalidate(page);
  page.taskSnapshot = null;
}
function start(page, immediate = true) {
  stop(page);
  if (!page.applyTasks) page.setData({ count: 0, taskError: '' });
  if (!ownerToken()) {
    reset();
    return;
  }
  if (immediate) poll(page);
  page.taskTimer = setInterval(() => poll(page), 5000);
}
module.exports = { start, stop, invalidate, poll, apply, tick, reset, taskCards, validate };
