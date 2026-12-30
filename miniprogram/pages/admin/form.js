const settingFields = [
  ['name', '门店名称'],
  ['phone', '联系电话'],
  ['community', '小区名称'],
  ['open', '配送开始时间（HH:mm）'],
  ['close', '配送结束时间（HH:mm）'],
  ['etaMinutes', '预计送达分钟数'],
  ['maxImmediate', '即时待处理订单上限'],
  ['bookingDays', '可预约天数（含今天）'],
  ['cutoffMinutes', '预约提前截止分钟数'],
  ['prepareMinutes', '预约提前准备分钟数'],
  ['slotCapacity', '新增预约时段默认容量'],
].map(([key, label]) => ({ key, label }));
const numeric = [
  'etaMinutes',
  'maxImmediate',
  'bookingDays',
  'cutoffMinutes',
  'prepareMinutes',
  'slotCapacity',
];
const blank = () => ({
  name: '',
  spec: '',
  category: '',
  image: '',
  price: '',
  stock: '',
  active: true,
});
function settingsForm(settings) {
  return {
    settings: { ...settings, slots: settings.slots.map((slot) => ({ ...slot })) },
    dirty: false,
    conflict: false,
    fields: settingFields.map((f) => ({
      ...f,
      value: settings[f.key],
      numeric: numeric.includes(f.key),
    })),
    buildingsText: settings.buildings.join('\n'),
  };
}
module.exports = { blank, numeric, settingsForm };
