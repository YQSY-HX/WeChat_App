const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const { BusinessError, fail } = require('./errors');
function createSessions({ repo, clock, ownerKey, wechat }) {
  const scope = wechat?.scope || 'local';
  const attempts = new Map();
  const hash = (token) => createHash('sha256').update(token).digest('hex');
  // 本机顾客有独立的续期凭证，不能直接用它访问业务或续期店主权限。
  function issue(role, id = randomBytes(16).toString('hex'), refreshToken) {
    const token = randomBytes(32).toString('hex');
    const expires = clock() + 86400000;
    repo.saveSession(hash(token), { id, role, expires, scope });
    return { token, role, id, expires, refreshToken };
  }
  function saveRefreshToken(id) {
    const token = randomBytes(32).toString('hex');
    repo.saveSession(hash('renew:' + token), {
      id,
      role: 'customer',
      expires: clock() + 30 * 86400000,
    });
    return token;
  }
  const equal = (a, b) => {
    const x = Buffer.from(String(a || '')),
      y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };
  function localLogin(data, ip) {
    if (wechat) fail('当前使用微信登录', 403);
    if (data.ownerKey !== undefined) {
      const a = attempts.get(ip) || { count: 0, start: clock() };
      if (clock() - a.start > 60000) {
        a.count = 0;
        a.start = clock();
      }
      a.count++;
      attempts.set(ip, a);
      if (a.count > 5) throw new BusinessError('尝试过于频繁，请一分钟后重试', 429);
      if (
        typeof data.ownerKey !== 'string' ||
        ownerKey.length < 16 ||
        !equal(data.ownerKey, ownerKey)
      )
        throw new BusinessError('店主开发口令无效，或服务端未配置', 403);
      return issue('owner');
    }
    if (data.refreshToken) {
      const previous =
        typeof data.refreshToken === 'string' && repo.session(hash('renew:' + data.refreshToken));
      if (!previous || previous.role !== 'customer' || previous.expires <= clock()) {
        throw new BusinessError(
          '本机顾客凭证已过期，请先联系店主核对历史订单',
          401,
          'CUSTOMER_EXPIRED'
        );
      }
      repo.renewSession(hash('renew:' + data.refreshToken), {
        ...previous,
        expires: clock() + 30 * 86400000,
      });
      return issue('customer', previous.id, data.refreshToken);
    }
    const id = randomBytes(16).toString('hex');
    return issue('customer', id, saveRefreshToken(id));
  }
  async function wechatLogin(data) {
    if (!wechat) fail('本地模式未启用微信登录', 403);
    if (!['customer', 'owner'].includes(data.role)) fail('登录身份无效');
    const id = await wechat.identify(data.code);
    if (data.role === 'owner' && !wechat.isOwner(id))
      fail('当前微信账号尚未获得店主授权', 403, 'OWNER_NOT_ALLOWED');
    return issue(data.role, id);
  }
  function authenticate(token) {
    const actor = /^[a-f0-9]{64}$/.test(token) && repo.session(hash(token));
    if (
      !actor ||
      actor.expires <= clock() ||
      (actor.scope ?? 'local') !== scope ||
      (wechat && actor.role === 'owner' && !wechat.isOwner(actor.id))
    )
      throw new BusinessError('登录已过期，请重新登录', 401);
    return actor.role === 'owner' ? { ...actor, sessionKey: hash(token) } : actor;
  }
  function upgrade(token, actor) {
    if (wechat || actor.role !== 'customer') fail('当前会话无法升级', 403);
    return { id: actor.id, token, refreshToken: saveRefreshToken(actor.id) };
  }
  function logout(token) {
    repo.revokeSession(hash(token));
    return { ok: true };
  }
  return { localLogin, wechatLogin, authenticate, upgrade, logout };
}
module.exports = { createSessions };
