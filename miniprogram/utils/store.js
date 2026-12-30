const { prefix } = require('./client');
const KEY = prefix + 'cart-v2';
const PENDING = prefix + 'pending-checkout-v1';
function pending() {
  return wx.getStorageSync(PENDING) || null;
}
function begin(key, userId, items) {
  if (pending()) throw new Error('请先核对上次下单结果');
  const current = cart();
  if (
    Object.keys(current).length !== items.length ||
    items.some((p) => current[p.id] !== p.quantity)
  ) {
    throw new Error('购物车已变更，请重新核对商品');
  }
  const entry = { key, userId, quantities: current };
  wx.setStorageSync(PENDING, entry);
  return entry;
}
function complete(key, placed) {
  const saved = pending();
  if (!saved || saved.key !== key) return false;
  if (placed) {
    const current = cart();
    for (const [id, quantity] of Object.entries(saved.quantities)) {
      if (current[id] > quantity) current[id] -= quantity;
      else delete current[id];
    }
    wx.setStorageSync(KEY, current);
    updateBadge();
  }
  wx.removeStorageSync(PENDING);
  return true;
}
function cart() {
  return wx.getStorageSync(KEY) || {};
}
function updateBadge() {
  const count = Object.values(cart()).reduce((n, q) => n + q, 0);
  if (count && wx.setTabBarBadge)
    wx.setTabBarBadge({ index: 1, text: count > 99 ? '99+' : String(count) });
  else if (wx.removeTabBarBadge) wx.removeTabBarBadge({ index: 1 });
}
function change(id, delta, stock) {
  const value = cart();
  value[id] = Math.max(0, Math.min(stock, (value[id] || 0) + delta));
  if (!value[id]) delete value[id];
  wx.setStorageSync(KEY, value);
  updateBadge();
}
function clear() {
  wx.removeStorageSync(KEY);
  updateBadge();
}
function lines(products) {
  const value = cart();
  return products
    .filter((p) => value[p.id] > 0)
    .map((p) => ({
      ...p,
      quantity: value[p.id],
      displayPrice: (p.price / 100).toFixed(2),
      amount: ((p.price * value[p.id]) / 100).toFixed(2),
      invalid: value[p.id] > p.stock,
    }));
}
module.exports = { cart, change, clear, lines, pending, begin, complete };
