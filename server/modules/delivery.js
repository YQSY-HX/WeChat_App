const { text, fail } = require('../errors');
const { ready: storeReady } = require('./settings');
const ACTIVE = ['awaiting_acceptance', 'accepted', 'picking', 'delivering'];
function chinaParts(now) {
  const date = new Date(now + 8 * 3600000);
  return { day: date.toISOString().slice(0, 10), time: date.toISOString().slice(11, 16) };
}
function reservationSlots(s, now) {
  const result = [];
  for (let day = 0; day < s.bookingDays; day++) {
    const date = chinaParts(now + day * 86400000).day;
    for (const range of s.slots) {
      const start = Date.parse(`${date}T${range.start}:00+08:00`);
      const end = Date.parse(`${date}T${range.end}:00+08:00`);
      if (start - now >= s.cutoffMinutes * 60000)
        result.push({
          id: `${date}/${range.start}`,
          start,
          end,
          label: `${date} ${range.start}—${range.end}`,
          capacity: range.capacity,
        });
    }
  }
  return result;
}
function slotLoad(s, slot, exceptId) {
  // 门店调整时段后，已经承诺的旧时间仍然占用重叠的配送能力。
  return s.slotLoad(slot, exceptId);
}
function availableSlots(s, now) {
  return reservationSlots(s.settings, now).map((slot) => ({
    ...slot,
    remaining: Math.max(0, slot.capacity - slotLoad(s, slot)),
  }));
}
function chooseSlot(s, body, now, exceptId) {
  const slot = reservationSlots(s.settings, now).find((slot) => slot.id === body.slotId);
  if (!slot || slot.end !== body.slotEnd)
    fail('预约时段已失效或变更，请重新选择', 409, 'SLOT_CHANGED');
  if (slotLoad(s, slot, exceptId) >= slot.capacity) fail('该预约时段已满', 409, 'SLOT_CHANGED');
  return slot;
}
function immediateLoad(s, now, exceptId) {
  return s.immediateLoad(now + s.settings.prepareMinutes * 60000, exceptId);
}
function availability(s, now) {
  const c = s.settings;
  const time = chinaParts(now).time;
  const outside = time < c.open || time >= c.close;
  const load = immediateLoad(s, now);
  const ready = storeReady(s);
  const closed =
    !c.enabled || !ready
      ? '门店筹备中或暂无可售商品'
      : c.pause === 'all'
        ? '门店已暂停全部接单'
        : c.requireDuty && !s.dutyCount
          ? '店主暂未在线，已暂停新订单'
          : c.bookingWithinHours && outside
            ? '请在 ' + c.open + ' 至 ' + c.close + ' 期间提交订单，预约时段可提前查看'
            : '';
  const immediateBlocked =
    closed ||
    (c.pause === 'immediate'
      ? '当前不接受即时配送'
      : outside
        ? '当前不在即时配送时间内'
        : load >= c.maxImmediate
          ? '即时配送暂时满额'
          : '');
  return {
    ready,
    immediateLoad: load,
    closed,
    immediateBlocked,
    dutyBlocked: !!(c.enabled && ready && c.pause !== 'all' && c.requireDuty && !s.dutyCount),
  };
}

function addressFor(settings, a = {}) {
  if (
    !a ||
    !settings.buildings.includes(a.building) ||
    !text(a.name, 30) ||
    typeof a.phone !== 'string' ||
    !/^1\d{10}$/.test(a.phone) ||
    !text(a.room, 60)
  )
    fail('请选择有效楼栋，并填写收货人、手机号和门牌');
  return { name: text(a.name, 30), phone: a.phone, building: a.building, room: text(a.room, 60) };
}
function plan(s, body, now) {
  const limits = availability(s, now);
  if (limits.closed) fail(limits.closed);
  if (!['now', 'scheduled'].includes(body.mode)) fail('请选择配送方式');
  const address = addressFor(s.settings, body.address);
  if (body.mode === 'now' && limits.immediateBlocked)
    fail(limits.immediateBlocked + '，请稍后或预约');
  const slot = body.mode === 'scheduled' ? chooseSlot(s, body, now) : null;
  if (!['refund_missing', 'contact_first'].includes(body.missing)) fail('请选择缺货处理方式');
  if (typeof body.leaveAtDoor !== 'boolean') fail('请确认交付方式');
  if (body.leaveAtDoor) fail('当面付款订单需要当面交付，不支持放门口');
  return { address, slot };
}

function modify(s, o, actor, body, now) {
  if (!['awaiting_acceptance', 'accepted', 'picking'].includes(o.status))
    fail('配送开始后不能修改地址或时段');
  changePlan(s, o, actor, body, now);
}
function changePlan(s, o, actor, body, now) {
  if (body.customerConfirmed !== true || !text(body.note)) fail('修改前须联系顾客并记录确认结果');
  const before = {
    address: structuredClone(o.address),
    mode: o.mode,
    deliveryLabel: o.deliveryLabel,
  };
  if (body.slotId && body.immediate) fail('只能选择一种配送方式');
  if (body.address) o.address = addressFor(s.settings, body.address);
  if (body.slotId) {
    const slot = chooseSlot(s, body, now, o.id);
    o.mode = 'scheduled';
    o.slotId = slot.id;
    o.slotStart = slot.start;
    o.slotEnd = slot.end;
    o.deliveryLabel = slot.label;
    o.expectedAt = slot.end;
  }
  if (body.immediate) {
    if (
      s.settings.pause !== 'none' ||
      chinaParts(now).time < s.settings.open ||
      chinaParts(now).time >= s.settings.close
    )
      fail('当前不接受即时配送');
    const load = immediateLoad(s, now, o.id);
    if (load >= s.settings.maxImmediate) fail('即时配送暂时满额');
    o.mode = 'now';
    o.slotId = '';
    o.slotStart = null;
    o.slotEnd = null;
    o.etaMinutes = s.settings.etaMinutes;
    o.deliveryLabel = `预计${o.etaMinutes}分钟送达（电话确认调整）`;
    o.expectedAt = now + o.etaMinutes * 60000;
  }
  if (!body.address && !body.slotId && !body.immediate) fail('请选择修改内容');
  o.modifications = o.modifications || [];
  o.modifications.push({ before, note: text(body.note), at: now, actor: actor.id });
}

// 配送失败先冻结货品，暂停占用配送名额。取回核验或确认改约后再处理。
function failed(o, actor, body, now) {
  if (o.status !== 'delivering') fail('仅配送中订单可记录未能交付');
  if (!text(body.reason)) fail('请填写未能交付的原因');
  o.status = 'delivery_failed';
  o.deliveryFailures ??= [];
  o.deliveryFailures.push({ reason: text(body.reason), at: now, actor: actor.id });
}

function reschedule(s, o, actor, body, now) {
  if (o.status !== 'delivery_failed' || o.cancelRequested) fail('请先核对未交付状态和取消申请');
  if (!body.slotId || body.immediate) fail('请选择重新配送的预约时段');
  if (!s.settings.enabled || s.settings.pause === 'all') fail('门店已暂停接单，请稍后改约');
  changePlan(s, o, actor, body, now);
  o.status = 'accepted';
}
module.exports = {
  ACTIVE,
  reservationSlots,
  availableSlots,
  availability,
  immediateLoad,
  plan,
  modify,
  failed,
  reschedule,
};
