const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { resolve } = require('node:path');
test('每个注册页面都有可解析的页面JSON及必要入口文件', () => {
  const app = JSON.parse(readFileSync('miniprogram/app.json', 'utf8'));
  for (const page of app.pages) {
    for (const ext of ['js', 'json', 'wxml'])
      assert.ok(existsSync(`miniprogram/${page}.${ext}`), `${page}缺少.${ext}文件`);
    const config = JSON.parse(readFileSync(`miniprogram/${page}.json`, 'utf8'));
    assert.equal(typeof config, 'object');
    assert.ok(config && !Array.isArray(config));
    assert.equal(typeof config.navigationBarTitleText, 'string');
  }
});
test('所有小程序页面注册、事件绑定与页面导航目标存在', () => {
  const config = JSON.parse(readFileSync('miniprogram/app.json', 'utf8'));
  const registered = new Set(config.pages);
  const memory = {};
  global.wx = {
    getStorageSync: (k) => memory[k],
    setStorageSync: (k, v) => (memory[k] = v),
    removeStorageSync: (k) => delete memory[k],
  };
  let page;
  global.Page = (value) => {
    page = value;
  };
  for (const path of config.pages) {
    assert.ok(existsSync(`miniprogram/${path}.wxml`));
    require(resolve(`miniprogram/${path}.js`));
    const markup = readFileSync(`miniprogram/${path}.wxml`, 'utf8');
    for (const match of markup.matchAll(/(?:bind|catch)(?:tap|input|change)="([A-Za-z]+)"/g))
      assert.equal(typeof page[match[1]], 'function', `${path}: ${match[1]}`);
    const js = readFileSync(`miniprogram/${path}.js`, 'utf8');
    for (const match of js.matchAll(/\/pages\/[a-z]+\/index/g))
      assert.ok(registered.has(match[0].slice(1)), match[0]);
  }
});
test('购物车数量限制和失效库存提示', () => {
  const cart = require('../miniprogram/utils/store');
  cart.clear();
  cart.change('p', 5, 2);
  assert.equal(cart.cart().p, 2);
  assert.equal(cart.lines([{ id: 'p', price: 199, stock: 1 }])[0].invalid, true);
  cart.change('p', -5, 2);
  assert.deepEqual(cart.cart(), {});
});
