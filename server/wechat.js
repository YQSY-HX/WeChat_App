const { createHash } = require('node:crypto');
const { fail } = require('./errors');

// 登录只向固定的微信服务端发送短时凭证。网络请求在 SQLite 事务之外完成。
function wechatIdentity({ appId, secret, ownerOpenIds = [], ownerIds = [], fetchImpl = fetch }) {
  if (!appId || !secret) throw new Error('微信联调需配置服务端 AppID 和 AppSecret');
  const scope = 'wechat:' + appId;
  const userId = (openid) =>
    'wx-' +
    createHash('sha256')
      .update(scope + '\0' + openid)
      .digest('hex');
  const allowed = new Set(
    ownerOpenIds
      .map((v) => v.trim())
      .filter(Boolean)
      .map(userId)
  );
  for (const id of ownerIds) if (/^wx-[a-f0-9]{64}$/.test(id)) allowed.add(id);
  const isOwner = (id) => allowed.has(id);
  async function exchange(code) {
    if (typeof code !== 'string' || !code.trim() || code.length > 512)
      fail('缺少有效的微信登录凭证');
    const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
    url.search = new URLSearchParams({
      appid: appId,
      secret,
      js_code: code,
      grant_type: 'authorization_code',
    });
    let data;
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error();
      data = await response.json();
    } catch {
      fail('微信登录服务暂时不可用，请稍后重试', 503, 'WECHAT_UNAVAILABLE');
    }
    if (data?.errcode === 40029 || data?.errcode === 40163)
      fail('微信登录凭证失效，请重新登录', 400, 'WECHAT_CODE_INVALID');
    if (data?.errcode || typeof data?.openid !== 'string' || !data.openid.trim())
      fail('微信暂时无法确认身份，请稍后重试', 503, 'WECHAT_UNAVAILABLE');
    return data.openid;
  }
  async function identify(code) {
    return userId(await exchange(code));
  }
  async function confirmRecipient(code, id) {
    const openid = await exchange(code);
    if (userId(openid) !== id) fail('当前微信身份与下单账号不一致', 403);
    return openid;
  }
  return { scope, isOwner, identify, confirmRecipient };
}
function fromEnvironment(env) {
  const mode = env.STORE_AUTH_MODE || 'local';
  if (mode === 'local') return null;
  if (mode !== 'wechat') throw new Error('STORE_AUTH_MODE 仅支持 local 或 wechat');
  return wechatIdentity({
    appId: env.WECHAT_APP_ID,
    secret: env.WECHAT_APP_SECRET,
    ownerIds: (env.WECHAT_OWNER_IDS || '').split(',').map((id) => id.trim()),
    ownerOpenIds: (env.WECHAT_OWNER_OPENIDS || '').split(','),
  });
}
module.exports = { wechatIdentity, fromEnvironment };
