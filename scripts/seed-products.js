// 显式运行才导入测试商品；不覆盖已有商品、价格或库存，不改变门店设置。
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const products = require('../data/sample-products.json');
const base = 'http://127.0.0.1:8787';
async function request(path, method, data, token) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token || ''}` },
    body: data ? JSON.stringify(data) : undefined,
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error || `接口错误 ${res.status}`);
  return result;
}
async function main() {
  if (process.env.NODE_ENV === 'production') throw new Error('测试商品不能导入生产环境');
  const health = await request('/health', 'GET');
  if (health.mode !== 'local-development' || health.realPayments !== false)
    throw new Error('仅允许向本地开发服务导入');
  if (products.length !== 30 || new Set(products.map((p) => p.id)).size !== 30)
    throw new Error('测试商品应恰好30种且标识唯一');
  const ownerKey =
    process.env.DEV_OWNER_KEY ||
    readFileSync(join(__dirname, '../server/data/dev-owner-key.txt'), 'utf8').trim();
  const { token } = await request('/api/dev/session', 'POST', { ownerKey });
  const before = await request('/api/admin', 'GET', undefined, token);
  let added = 0,
    skipped = 0;
  for (const product of products) {
    if (
      before.products.some(
        (p) => p.id === product.id || (p.name === product.name && p.spec === product.spec)
      )
    ) {
      skipped++;
      continue;
    }
    await request('/api/admin/products', 'POST', { ...product, image: '', active: true }, token);
    added++;
  }
  const after = await request('/api/admin', 'GET', undefined, token);
  if (JSON.stringify(before.settings) !== JSON.stringify(after.settings))
    throw new Error('门店配置在导入期间发生变化，请检查');
  console.log(
    `导入完成：新增${added}种，跳过${skipped}种，当前共${after.products.length}种商品。价格和库存均为测试数据，未修改营业配置。`
  );
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
