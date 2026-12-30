const { loginCode } = require('./client');
// 顾客点击后直接调用，拒绝或调用失败均不影响订单。
function request(template) {
  return new Promise((resolve, reject) => {
    if (!wx.requestSubscribeMessage) return reject(new Error('当前环境无法调起微信订阅'));
    wx.requestSubscribeMessage({
      tmplIds: [template],
      success: (r) => resolve(r?.[template] === 'accept'),
      fail: () => reject(new Error('微信订阅授权未完成，订单不受影响')),
    });
  });
}
async function subscribe() {
  const choice = this.data.subscription;
  if (
    typeof choice?.trial !== 'boolean' ||
    !choice.template ||
    choice.recorded ||
    this.owner ||
    this.data.busy ||
    this.hidden ||
    this.disposed ||
    this.data.subscribing ||
    this.data.offline
  )
    return;
  const attempt = (this.subscriptionAttempt = {});
  const active = () =>
    this.subscriptionAttempt === attempt &&
    !this.disposed &&
    !this.hidden &&
    this.data.subscription?.template === choice.template &&
    this.data.subscription.trial === choice.trial;
  this.setData({ subscribing: true, subscribeNote: '' });
  try {
    const accepted = await request(choice.template);
    if (!active()) return;
    if (!accepted) return this.setData({ subscribeNote: '未同意订阅，订单不受影响' });
    const data = { template: choice.template, result: 'accept' };
    if (!choice.trial) {
      data.code = await loginCode();
      data.trial = false;
      if (!active()) return;
    }
    const reply = await this.request(
      '/api/orders/' + encodeURIComponent(this.id) + '/subscribe-delivery',
      'POST',
      data
    );
    if (!active()) return;
    if (!reply.recorded || reply.trial !== choice.trial) throw new Error('订阅结果未确认，请刷新');
    this.setData({ subscription: { ...choice, recorded: true } });
  } catch (e) {
    if (active()) this.setData({ subscribeNote: e.message || '未完成订阅，订单不受影响' });
  } finally {
    if (!this.disposed && this.subscriptionAttempt === attempt) {
      this.subscriptionAttempt = null;
      this.setData({ subscribing: false });
    }
  }
}
module.exports = { subscribe };
