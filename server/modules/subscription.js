const { fail } = require('../errors');
const outbox = require('../db/outbox');
function eligible(o) {
  return (
    o.paymentMode === 'cod' &&
    ['awaiting_acceptance', 'accepted', 'picking', 'delivering'].includes(o.status)
  );
}
// 字符串配置始终只演练授权。真实发送使用单独的显式配置和重新确认的微信身份。
function preview(s, o, config) {
  if (!config || !eligible(o)) return null;
  if (typeof config === 'string')
    return { template: config, recorded: o.deliveryTrial?.template === config, trial: true };
  return {
    template: config.template,
    recorded: outbox.recorded(s.db, o.id, config.template),
    trial: false,
  };
}
function record(s, o, config, input, now, recipient) {
  const choice = preview(s, o, config);
  if (!choice) fail('当前订单不支持送达订阅', 409);
  if (input.template !== choice.template || input.result !== 'accept')
    fail('未确认此模板的订阅选择');
  if (!choice.trial) {
    if (input.trial !== false || !recipient) fail('请重新确认微信订阅身份', 403);
    return outbox.register(s.db, o, choice.template, recipient, now);
  }
  if (choice.recorded) return false;
  o.deliveryTrial = { template: choice.template, at: now };
  s.saveOrder(o);
  return true;
}
module.exports = { preview, record };
