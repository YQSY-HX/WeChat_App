const api = require('../../utils/api');
function chooseProduct(products, page, done) {
  const list = products.slice(page * 5, page * 5 + 5);
  const more = products.length > (page + 1) * 5;
  wx.showActionSheet({
    itemList: [
      ...list.map((p) => `${p.name} ${p.spec} ¥${api.money(p.price)}`),
      ...(more ? ['下一页商品'] : []),
    ],
    success: (r) => {
      if (r.tapIndex === list.length) chooseProduct(products, page + 1, done);
      else done(list[r.tapIndex]);
    },
  });
}
function chooseOptions(items, page, done) {
  const list = items.slice(page * 5, page * 5 + 5),
    more = items.length > (page + 1) * 5;
  if (!list.length) return api.error(new Error('暂无可选项'));
  wx.showActionSheet({
    itemList: [...list.map((i) => i.label), ...(more ? ['下一页'] : [])],
    success: (r) => {
      if (r.tapIndex === list.length) chooseOptions(items, page + 1, done);
      else done(list[r.tapIndex]);
    },
  });
}
function chooseLine(lines, page, done) {
  const list = lines.slice(page * 4, page * 4 + 4),
    more = lines.length > (page + 1) * 4;
  wx.showActionSheet({
    itemList: ['整单问题', ...list.map((l) => l.name), ...(more ? ['下一页商品'] : [])],
    success: (r) => {
      if (r.tapIndex === 0) done(lines.map((l) => l.productId));
      else if (r.tapIndex > list.length) chooseLine(lines, page + 1, done);
      else done([list[r.tapIndex - 1].productId]);
    },
  });
}

function returnQuantities(order, done) {
  const quantities = [];
  const next = () => {
    const line = order.lines[quantities.length];
    if (!line) {
      const total = quantities.reduce((sum, n) => sum + n, 0);
      wx.showModal({
        title: '确认已退回门店',
        content:
          '货物已退回并核对，可重新销售 ' +
          total +
          ' 件。确认后只补回这些数量，订单取消，无需收退款。',
        confirmText: '确认退回',
        success: (r) => {
          if (r.confirm) done(quantities);
        },
      });
      return;
    }
    if (!line.remaining) {
      quantities.push(0);
      return next();
    }
    wx.showModal({
      title: '核对可售数量',
      editable: true,
      placeholderText: (line.replacement || line).name + '，可售 0 至 ' + line.remaining + ' 件',
      success: (r) => {
        if (!r.confirm) return;
        const count = Number(r.content);
        if (!/^\d+$/.test((r.content || '').trim()) || count > line.remaining)
          return api.error(new Error('可售件数应在 0 至 ' + line.remaining + ' 之间'));
        quantities.push(count);
        next();
      },
    });
  };
  next();
}
module.exports = { chooseLine, chooseOptions, chooseProduct, returnQuantities };
