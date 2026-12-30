const { integer, text, fail, isRecord } = require('../errors');
const DEFAULT = {
  settings: {
    version: 0,
    name: '',
    phone: '',
    community: '',
    buildings: [],
    enabled: false,
    bookingWithinHours: false,
    requireDuty: false,
    pause: 'none',
    open: '08:00',
    close: '22:00',
    etaMinutes: 10,
    maxImmediate: 3,
    prepareMinutes: 15,
    bookingDays: 2,
    cutoffMinutes: 30,
    slotCapacity: 3,
    slots: [],
  },
  products: [],
  orders: [],
  refunds: [],
  audit: [],
};
const validTime = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
function ready(s, c = s.settings) {
  return Boolean(
    c.name && /^1\d{10}$/.test(c.phone) && c.community && c.buildings.length && s.hasStock()
  );
}
// 旧库没有版本字段，读取时视为 0，第一次保存才落库。
function settingsView(s) {
  return {
    requireDuty: false,
    bookingWithinHours: false,
    ...s.settings,
    version: s.settings.version ?? 0,
  };
}

function updateSettings(s, patch) {
  const current = settingsView(s);
  if (patch.version !== current.version)
    fail('门店配置已变化，请刷新并核对后再保存', 409, 'SETTINGS_CHANGED');
  const c = { ...current, version: current.version + 1 };
  for (const key of ['name', 'phone', 'community']) if (key in patch) c[key] = text(patch[key]);
  if ('buildings' in patch) {
    if (!Array.isArray(patch.buildings)) fail('楼栋需为列表');
    c.buildings = [...new Set(patch.buildings.map((x) => text(x, 40)).filter(Boolean))];
  }
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') fail('营业开关格式不正确');
    c.enabled = patch.enabled;
  }
  if ('bookingWithinHours' in patch) {
    if (typeof patch.bookingWithinHours !== 'boolean') fail('预约接单时间开关格式不正确');
    c.bookingWithinHours = patch.bookingWithinHours;
  }
  if ('requireDuty' in patch) {
    if (typeof patch.requireDuty !== 'boolean') fail('值守保护开关格式不正确');
    c.requireDuty = patch.requireDuty;
  }
  if ('pause' in patch) {
    if (!['none', 'immediate', 'all'].includes(patch.pause)) fail('暂停状态不正确');
    c.pause = patch.pause;
  }
  for (const [key, min, max] of [
    ['etaMinutes', 1, 240],
    ['maxImmediate', 1, 100],
    ['prepareMinutes', 1, 240],
    ['bookingDays', 1, 14],
    ['cutoffMinutes', 0, 1440],
    ['slotCapacity', 1, 100],
  ])
    if (key in patch) c[key] = integer(patch[key], min, max, key);
  for (const key of ['open', 'close'])
    if (key in patch) {
      if (!validTime(patch[key])) fail('营业时间格式应为HH:mm');
      c[key] = patch[key];
    }
  if (c.open >= c.close) fail('首版营业时间需在同一天，开始早于结束');
  if ('slots' in patch) {
    if (!Array.isArray(patch.slots)) fail('预约时段需为列表');
    c.slots = patch.slots
      .map((slot) => {
        if (
          !isRecord(slot) ||
          !validTime(slot.start) ||
          !validTime(slot.end) ||
          slot.start >= slot.end ||
          slot.start < c.open ||
          slot.end > c.close
        )
          fail('预约时段必须位于营业时间内且开始早于结束');
        return {
          start: slot.start,
          end: slot.end,
          capacity: integer(
            slot.capacity === undefined ? c.slotCapacity : slot.capacity,
            1,
            100,
            '预约容量'
          ),
        };
      })
      .sort((a, b) => a.start.localeCompare(b.start));
    if (c.slots.some((slot, i) => i && slot.start < c.slots[i - 1].end)) fail('预约时段不能重叠');
  }
  if (c.slots.some((slot) => slot.start < c.open || slot.end > c.close))
    fail('营业时间需覆盖已有预约时段');

  const pauseOnly =
    s.settings.enabled &&
    c.pause !== 'none' &&
    (c.pause === 'all' || s.settings.pause !== 'all') &&
    Object.keys(c).every(
      (k) => ['pause', 'version'].includes(k) || JSON.stringify(c[k]) === JSON.stringify(current[k])
    );
  if (c.enabled && !pauseOnly && !ready(s, c)) fail('请先填写门店电话、小区楼栋并上架有库存商品');
  s.saveSettings(c);
  return c;
}
module.exports = { DEFAULT, ready, settingsView, updateSettings };
