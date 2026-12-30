const { randomUUID } = require('node:crypto');
const { integer, text, fail } = require('../errors');
function saveProduct(s, input) {
  if (
    input.id !== undefined &&
    (typeof input.id !== 'string' ||
      !input.id.trim() ||
      ['__proto__', 'constructor', 'prototype'].includes(input.id))
  )
    fail('商品编号无效');
  if (input.active !== undefined && typeof input.active !== 'boolean') fail('上架状态不正确');
  const id = input.id || randomUUID();
  const old = s.product(id);
  if (old && input.version !== old.version)
    fail('商品库存已变化，请刷新后重新编辑', 409, 'STOCK_CHANGED');
  const p = {
    id,
    version: old ? old.version + 1 : 1,
    name: text(input.name, 60),
    spec: text(input.spec, 60),
    category: text(input.category, 30),
    image: text(input.image, 500),
    price: integer(input.price, 1, 10000000, '售价（分）'),
    stock: integer(input.stock, 0, 100000, '库存'),
    active: input.active !== false,
  };
  if (!p.name || !p.spec || !p.category) fail('请填写商品名、规格和分类');
  if (p.image && !/^https:\/\//.test(p.image)) fail('商品图片请使用HTTPS地址');
  s.saveProduct(p);
  return p;
}
function reserve(s, items) {
  const seen = new Set();
  const changes = [];
  const lines = items.map((item) => {
    if (seen.has(item.id)) fail('商品不能重复');
    seen.add(item.id);
    const p = s.product(item.id);
    const quantity = integer(item.quantity, 1, 999, '购买数量');
    if (!p?.active || p.stock < quantity)
      fail('部分商品已售罄或库存不足，请刷新购物车', 409, 'STOCK_CHANGED');
    if (item.price !== p.price || item.spec !== p.spec || item.name !== p.name) {
      changes.push({ id: p.id, name: p.name, spec: p.spec, price: p.price });
    }
    return {
      productId: p.id,
      name: p.name,
      spec: p.spec,
      price: p.price,
      quantity,
      returnedQuantity: 0,
    };
  });
  if (changes.length) fail('商品信息有变化，请核对后再提交', 409, 'QUOTE_CHANGED', changes);
  for (const line of lines) {
    const p = s.product(line.productId);
    p.stock -= line.quantity;
    p.version++;
    s.saveProduct(p);
  }
  const total = lines.reduce((n, l) => n + l.price * l.quantity, 0);
  return { lines, total };
}
function release(s, o) {
  for (const line of o.lines) {
    const p = s.product(line.replacement?.productId || line.productId);
    if (p) {
      p.stock += line.quantity - (line.returnedQuantity || 0);
      p.version++;
      s.saveProduct(p);
    }
  }
}

function missing(o, body, now) {
  if (!['accepted', 'picking'].includes(o.status)) fail('仅接单后拣货期间可处理缺货');
  const l = o.lines.find((l) => l.productId === body.productId);
  if (!l || l.replacement) fail('商品不存在或已替换，请核对商品并联系顾客');
  const qty = integer(body.quantity, 1, l.quantity - l.returnedQuantity, '缺货数量');
  if (o.missing === 'contact_first' && body.customerConfirmed !== true)
    fail('该顾客要求先电话确认');
  o.total -= l.price * qty;
  l.returnedQuantity += qty;
  // 缺货商品不回补可售库存，避免再次售卖实际缺失的商品。
  l.missingNote = text(body.reason) || '缺货减免';
  if (o.lines.every((line) => line.returnedQuantity === line.quantity)) {
    o.status = 'cancelled';
    o.closeReason = '整单缺货';
    o.closedAt = now;
    o.cancelRequested = false;
  }
}
function replace(s, o, body) {
  if (!['accepted', 'picking'].includes(o.status) || body.customerConfirmed !== true)
    fail('替换须在拣货期间并已电话征得顾客同意');
  const l = o.lines.find((l) => l.productId === body.productId);
  const p = s.product(body.replacementId);
  if (!l || l.replacement || l.returnedQuantity || !p?.active || p.id === l.productId)
    fail('请选择尚未处理的原商品和其他替换商品');
  const quote = body.replacementQuote;
  if (
    quote !== undefined &&
    (!quote || quote.price !== p.price || quote.name !== p.name || quote.spec !== p.spec)
  )
    fail('替换商品已变化，请与顾客重新确认', 409, 'QUOTE_CHANGED');
  if (p.price > l.price) fail('首版仅支持等价或更便宜替换，更贵商品请另行下单');
  if (p.stock < l.quantity) fail('替换商品库存不足');
  if (!text(body.note)) fail('请记录电话确认结果');
  o.total -= (l.price - p.price) * l.quantity;
  p.stock -= l.quantity;
  p.version++;
  s.saveProduct(p);
  l.replacement = {
    productId: p.id,
    name: p.name,
    spec: p.spec,
    price: p.price,
    note: text(body.note),
    quantity: l.quantity,
  };
}

// 每一行按实际带回且可再次销售的件数入库。缺货与未带回的部分不补回。
function returnStock(s, o, quantities) {
  if (!Array.isArray(quantities) || quantities.length !== o.lines.length)
    fail('请逐项核对可售数量');
  return o.lines.map((line, index) => {
    const productId = line.replacement?.productId || line.productId;
    const count = integer(
      quantities[index],
      0,
      line.quantity - (line.returnedQuantity || 0),
      '可售数量'
    );
    if (count) {
      const p = s.product(productId);
      if (!p) fail('退回商品不存在，请先核对库存');
      p.stock += count;
      p.version++;
      s.saveProduct(p);
    }
    return { productId, quantity: count };
  });
}

module.exports = { saveProduct, reserve, release, missing, replace, returnStock };
