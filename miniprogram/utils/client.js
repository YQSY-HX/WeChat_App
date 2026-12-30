const { baseUrl, authMode, storagePrefix } = require('../config');
const { fromResponse } = require('./errors');
const wechat = authMode === 'wechat';
const prefix = storagePrefix || (wechat ? 'wechat-' : '');
const storageKey = (name) => prefix + name;
const customerId = () => wx.getStorageSync(storageKey('customer-id')) || '';
const ownerToken = () => wx.getStorageSync(storageKey('owner-token')) || '';
function clearOwner() {
  wx.removeStorageSync(storageKey('owner-token'));
  // 顾客与店主身份独立，仅清除页面栈里的店主信息。
  if (typeof getCurrentPages === 'function') {
    for (const page of getCurrentPages()) if (page.clearOwnerView) page.clearOwnerView();
  }
}
function request(path, method = 'GET', data, owner = false, anonymous = false) {
  const tokenKey = storageKey(owner ? 'owner-token' : 'customer-token');
  const token = anonymous || path === '/api/catalog' ? '' : wx.getStorageSync(tokenKey) || '';
  return new Promise((resolve, reject) =>
    wx.request({
      url: baseUrl + path,
      method,
      data,
      timeout: 15000,
      header: { 'content-type': 'application/json', Authorization: token ? 'Bearer ' + token : '' },
      success(res) {
        try {
          if (
            res.statusCode >= 200 &&
            res.statusCode < 300 &&
            res.data &&
            typeof res.data === 'object' &&
            !res.data.error
          )
            return resolve(res.data);
          const error = fromResponse(res);
          if (error.code === 'UNAUTHORIZED' && token && token === wx.getStorageSync(tokenKey)) {
            if (owner) clearOwner();
            else wx.removeStorageSync(tokenKey);
          }
          reject(error);
        } catch (e) {
          reject(e);
        }
      },
      fail() {
        reject(
          Object.assign(
            new Error(
              wechat ? '连接失败，请检查网络后重试' : '连接失败，请检查网络及本地服务后重试'
            ),
            {
              code: 'NETWORK_ERROR',
            }
          )
        );
      },
    })
  );
}
function ownerRequest(path, method = 'GET', data) {
  return request(path, method, data, true);
}

function loginCode() {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new Error('微信登录未成功，请稍后重试'));
    wx.login({
      timeout: 8000,
      success: (r) => (r.code ? resolve(r.code) : failed()),
      fail: failed,
    });
  });
}
async function wechatSession(role) {
  const code = await loginCode();
  const result = await request('/api/wechat/session', 'POST', { code, role }, false, true);
  if (result.role !== role || !result.id || !result.token) throw new Error('未能确认微信登录结果');
  return result;
}
let signingIn;
async function startSession() {
  if (wechat) {
    const s = await wechatSession('customer');
    const prior = wx.getStorageSync(storageKey('customer-id'));
    if (prior && prior !== s.id) throw new Error('当前微信身份已变化，请使用原账号核对订单');
    wx.setStorageSync(storageKey('customer-id'), s.id);
    wx.setStorageSync(storageKey('customer-token'), s.token);
    return s.id;
  }
  const oldToken = wx.getStorageSync('customer-token');
  const refreshToken = wx.getStorageSync('customer-refresh');
  const userId = wx.getStorageSync('customer-id');
  let session;
  if (oldToken && !refreshToken) {
    // 在旧版的开发会话仍然有效时，原地升级，保留其订单归属。
    try {
      session = await request('/api/dev/upgrade', 'POST', {});
    } catch (error) {
      if (error.code !== 'UNAUTHORIZED') throw error;
      wx.setStorageSync('customer-id', 'expired-legacy');
      throw Object.assign(new Error('旧版开发会话已失效，请先核对历史订单'), {
        code: 'CUSTOMER_EXPIRED',
      });
    }
  } else {
    if (userId && !refreshToken) {
      throw Object.assign(new Error('缺少本机登录凭证，请先联系店主核对历史订单'), {
        code: 'CUSTOMER_EXPIRED',
      });
    }
    session = await request(
      '/api/dev/session',
      'POST',
      { refreshToken: refreshToken || undefined },
      false,
      true
    );
  }
  if (!session.id || !session.refreshToken || !session.token)
    throw new Error('请启动新版开发服务并重新编译小程序');
  if (userId && userId !== session.id) throw new Error('当前顾客身份已改变，请核对历史订单');
  wx.setStorageSync('customer-refresh', session.refreshToken);
  wx.setStorageSync('customer-id', session.id);
  wx.setStorageSync('customer-token', session.token);
  return session.id;
}
async function customer() {
  const id = wx.getStorageSync(storageKey('customer-id'));
  if (
    id &&
    wx.getStorageSync(storageKey('customer-token')) &&
    (wechat || wx.getStorageSync('customer-refresh'))
  )
    return id;
  if (!signingIn)
    signingIn = startSession().finally(() => {
      signingIn = null;
    });
  return signingIn;
}

async function call(path, method = 'GET', data, expectedId) {
  const id = await customer();
  if (expectedId && id !== expectedId) throw new Error('请使用原下单账号核对这笔订单');
  try {
    return await request(path, method, data);
  } catch (e) {
    // 只重试明确未执行的未授权请求。网络超时要由业务层核对。
    if (e.code !== 'UNAUTHORIZED' || (await customer()) !== id) throw e;
    return request(path, method, data);
  }
}
async function login(key, active = () => true) {
  let s;
  if (wechat) s = await wechatSession('owner');
  else {
    if (!key || key.length < 16) throw new Error('请输入至少16字符的店主开发口令');
    s = await request('/api/dev/session', 'POST', { ownerKey: key }, false, true);
  }
  if (s.role !== 'owner' || !s.token) throw new Error('店主登录失败');
  if (active()) wx.setStorageSync(storageKey('owner-token'), s.token);
}
module.exports = {
  customerId,
  loginCode,
  prefix,
  request,
  ownerRequest,
  ownerToken,
  clearOwner,
  call,
  customer,
  login,
  wechat,
};
