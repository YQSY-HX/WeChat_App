const api = require('../../utils/api');
const { chooseLine, chooseProduct, chooseOptions, returnQuantities } = require('./choices');
function prompt(title, placeholderText, callback) {
  wx.showModal({
    title,
    editable: true,
    placeholderText,
    success: (r) => {
      if (r.confirm && (r.content || '').trim()) callback(r.content.trim());
    },
  });
}

function collect(order, submit) {
  wx.showActionSheet({
    itemList: ['现金', '当面微信收款', '当面支付宝收款'],
    success: (r) => {
      const method = ['cash', 'wechat', 'alipay'][r.tapIndex];
      wx.showModal({
        title: '确认已收到款项',
        content: '确认已线下收到 ¥' + order.amount + '？本操作仅记账，不会扣款。',
        success: (r) => {
          if (r.confirm)
            submit('collect', { method, amount: order.total, confirmed: true }, order.version);
        },
      });
    },
  });
}
function refund(order, submit) {
  if (!order.canRefund) return;
  prompt('线下已退款金额（元）', '还可登记 ¥' + order.netDisplay, (raw) => {
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) return api.error(new Error('退款请输入最多两位小数的金额'));
    const amount = Math.round(Number(raw) * 100);
    if (amount <= 0 || amount > Math.round(Number(order.netDisplay) * 100)) {
      return api.error(new Error('请核对已退金额，还可登记 ¥' + order.netDisplay));
    }
    prompt('线下退款说明', '填写原因和退还方式', (reason) => {
      wx.showModal({
        title: '确认已在线下退还',
        content:
          '已登记退款 ¥' +
          order.refundedDisplay +
          '，确认另有一笔 ¥' +
          raw +
          ' 已退还？仅记录，不会转账。',
        success: (r) => {
          if (r.confirm) submit('refund', { amount, reason, confirmed: true }, order.version);
        },
      });
    });
  });
}
function missing(order, submit, productId) {
  const line = order.lines.find((l) => l.productId === productId);
  if (!line || !line.remaining) return;
  prompt('缺货数量', '本行剩余 ' + line.remaining + ' 件', (raw) => {
    const quantity = Number(raw);
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > line.remaining) {
      return api.error(new Error('请填写有效的缺货件数'));
    }
    const text =
      order.missing === 'contact_first' ? '已电话征得顾客同意？' : '确认按顾客预选规则处理？';
    wx.showModal({
      title: '缺货确认',
      content:
        line.name +
        ' 缺 ' +
        quantity +
        ' 件，减免 ¥' +
        api.money(line.price * quantity) +
        '。' +
        text,
      success: (r) => {
        if (r.confirm)
          submit(
            'missing',
            {
              productId,
              quantity,
              customerConfirmed: true,
              reason: '缺货减免，已按顾客意愿处理',
            },
            order.version
          );
      },
    });
  });
}
async function replace(order, submit, productId, active) {
  const token = api.ownerToken();

  const line = order.lines.find((l) => l.productId === productId);
  try {
    const catalog = await api.request('/api/catalog');
    if (!token || !active() || token !== api.ownerToken()) return;
    const products = catalog.products.filter(
      (p) => p.id !== productId && p.price <= line.price && p.stock >= line.remaining
    );
    if (!products.length) throw new Error('没有库存充足且不贵于原商品的替换品');
    chooseProduct(products, 0, (p) =>
      prompt('电话确认记录', '须先电话征得同意，再记录结果', (note) =>
        submit(
          'replace',
          {
            productId,
            replacementId: p.id,
            replacementQuote: { price: p.price, name: p.name, spec: p.spec },
            customerConfirmed: true,
            note,
          },
          order.version
        )
      )
    );
  } catch (e) {
    api.error(e);
  }
}
async function reschedule(order, submit, active) {
  try {
    const catalog = await api.request('/api/catalog');
    if (!api.ownerToken() || !active()) return;
    const slots = catalog.slots.filter((s) => s.remaining > 0);
    if (!slots.length) throw new Error('暂无可用预约时段，请核对门店设置');
    chooseOptions(slots, 0, (slot) =>
      prompt('电话确认改约', '记录已征得顾客同意的改约结果', (note) =>
        submit(
          'reschedule',
          { note, slotId: slot.id, slotEnd: slot.end, customerConfirmed: true },
          order.version
        )
      )
    );
  } catch (e) {
    api.error(e);
  }
}
async function modify(order, submit, active) {
  const version = order.version;
  const token = api.ownerToken();
  try {
    const c = await api.request('/api/catalog');
    if (!token || api.ownerToken() !== token || !active()) return;
    wx.showActionSheet({
      itemList: ['电话确认后修改地址', '电话确认后改为预约', '电话确认后改为尽快送达'],
      success: (r) => {
        const confirm = (data) =>
          prompt('顾客确认记录', '须先联系顾客，再记录确认结果', (note) =>
            submit('modify', { ...data, note, customerConfirmed: true }, version)
          );
        if (r.tapIndex === 0) {
          const buildings = c.settings.buildings.map((value) => ({ label: value, value }));
          chooseOptions(buildings, 0, (item) =>
            prompt('单元 / 门牌号', '填写新的单元和门牌', (room) =>
              confirm({ address: { ...order.address, building: item.value, room } })
            )
          );
        } else if (r.tapIndex === 1) {
          const slots = c.slots
            .filter((s) => s.remaining > 0 || s.id === order.slotId)
            .map((s) => ({ label: s.label, value: s.id, end: s.end }));
          if (!slots.length) return api.error(new Error('暂无可用预约时段'));
          chooseOptions(slots, 0, (item) => confirm({ slotId: item.value, slotEnd: item.end }));
        } else confirm({ immediate: true });
      },
    });
  } catch (e) {
    api.error(e);
  }
}
function aftersale(order, submit) {
  chooseLine(order.lines, 0, (productIds) =>
    prompt('申请售后', '描述遇到的问题', (reason) => {
      wx.showActionSheet({
        itemList: ['直接提交（无需照片）', '添加照片后提交（最多3张）'],
        success: (r) => {
          if (r.tapIndex === 0)
            return submit('aftersale', { reason, productIds, photos: [] }, order.version);
          wx.chooseMedia({
            count: 3,
            mediaType: ['image'],
            sizeType: ['compressed'],
            success: async (result) => {
              if (result.tempFiles.some((f) => f.size > 3 * 1024 * 1024))
                return api.error(new Error('每张照片不能超过3MB'));
              wx.showLoading({ title: '正在上传' });
              try {
                const photos = await api.uploadPhotos(result.tempFiles);
                wx.hideLoading();
                await submit('aftersale', { reason, productIds, photos }, order.version);
              } catch (e) {
                wx.hideLoading();
                api.error(e);
              }
            },
          });
        },
      });
    })
  );
}
module.exports = {
  prompt,
  collect,
  refund,
  missing,
  replace,
  modify,
  reschedule,
  aftersale,
  returnQuantities,
};
