const { isAbsolute, basename } = require('node:path');
const { createHash } = require('node:crypto');
const { noticeConfig } = require('./notice');
const { offsiteConfig } = require('./db/offsite');

function publicSettings(env) {
  const appId = env.WECHAT_APP_ID;
  if (!/^wx[a-f0-9]{16}$/.test(appId || '')) throw new Error('请配置体验版 WECHAT_APP_ID');
  const baseUrl = env.STORE_API_ORIGIN;
  const url = URL.parse(baseUrl);
  if (
    !url ||
    url.protocol !== 'https:' ||
    url.origin !== baseUrl ||
    url.port ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname) ||
    /\.(local|localhost|internal|invalid|test)$/.test(url.hostname)
  )
    throw new Error('STORE_API_ORIGIN 应为 HTTPS 公网域名，无路径、端口或末尾斜杠');
  const storagePrefix =
    'stage-' +
    createHash('sha256')
      .update(appId + '@' + baseUrl)
      .digest('hex')
      .slice(0, 16) +
    '-';
  return { appId, client: { baseUrl, authMode: 'wechat', storagePrefix } };
}
function staging(env) {
  if (
    env.NODE_ENV === 'production' ||
    env.STORE_ENV !== 'staging' ||
    env.STORE_AUTH_MODE !== 'wechat' ||
    env.DEV_OWNER_KEY
  )
    throw new Error(
      '体验环境须配置 STORE_ENV=staging、STORE_AUTH_MODE=wechat，禁用开发口令及生产启动'
    );
  const { appId } = publicSettings(env);
  if (!/^[a-zA-Z0-9_-]{24,128}$/.test(env.WECHAT_APP_SECRET || ''))
    throw new Error('请在服务端配置 WECHAT_APP_SECRET');
  const split = (v) => (v ? v.split(',').map((s) => s.trim()) : []);
  const owners = split(env.WECHAT_OWNER_OPENIDS),
    ids = split(env.WECHAT_OWNER_IDS);
  const enrolling = env.STORE_ENROLL_ONLY === '1';
  if (
    (env.STORE_ENROLL_ONLY && !['0', '1'].includes(env.STORE_ENROLL_ONLY)) ||
    owners.some((s) => !/^[-a-zA-Z0-9_]{16,128}$/.test(s)) ||
    new Set(owners).size !== owners.length ||
    ids.some((s) => !/^wx-[a-f0-9]{64}$/.test(s)) ||
    new Set(ids).size !== ids.length ||
    (enrolling ? owners.length + ids.length > 0 : owners.length + ids.length === 0)
  )
    throw new Error('请配置有效且不重复的店主名单。首次取号请设 STORE_ENROLL_ONLY=1 并留空名单');
  if (!isAbsolute(env.STORE_DB || '') || basename(env.STORE_DB) !== 'stage-' + appId + '.sqlite')
    throw new Error('STORE_DB 必须指定独立绝对路径，文件名为 stage-<AppID>.sqlite');
  if (env.PORT && (!/^\d+$/.test(env.PORT) || Number(env.PORT) < 1024 || Number(env.PORT) > 65535))
    throw new Error('PORT 端口无效');
  if (env.WECHAT_DELIVERY_TRIAL_TEMPLATE)
    throw new Error('请清除旧版演练模板，体验版须单独设置发送模板');
  const notice = noticeConfig(env);
  const offsite = offsiteConfig(env);
  if (enrolling && notice) throw new Error('店主取号期间请先留空发送模板与通知密钥');
  if (offsite && notice && notice.key.equals(offsite.key))
    throw new Error('备份密钥与通知密钥必须独立');
  return { notice, offsite, enrolling };
}
module.exports = { publicSettings, staging };
