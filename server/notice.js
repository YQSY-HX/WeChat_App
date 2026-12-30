const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');

function noticeConfig(env) {
  const template = env.WECHAT_DELIVERY_TEMPLATE;
  const fields = (env.WECHAT_DELIVERY_FIELDS || '').split(',').map((s) => s.trim());
  const key = env.WECHAT_NOTICE_KEY;
  if (!template && !key && !env.WECHAT_DELIVERY_FIELDS) return null;
  if (!/^[A-Za-z0-9_-]{10,128}$/.test(template || '') || env.WECHAT_DELIVERY_TRIAL_TEMPLATE)
    throw new Error('发送模板缺失、无效或与授权演练冲突');
  if (
    fields.length > 5 ||
    new Set(fields).size !== fields.length ||
    fields.some((name) => !/^(thing|time|character_string|phrase)[1-9]\d?$/.test(name))
  )
    throw new Error('WECHAT_DELIVERY_FIELDS 需与微信送达模板字段匹配');
  if (!/^[0-9a-f]{64}$/i.test(key || '') || /^([a-f0-9])\1+$/i.test(key))
    throw new Error('WECHAT_NOTICE_KEY 需单独生成 32 字节随机密钥，使用十六进制');
  return { template, fields, key: Buffer.from(key, 'hex') };
}

function createNotice({
  appId,
  secret,
  template,
  fields,
  key,
  fetchImpl = fetch,
  clock = Date.now,
}) {
  let cached;
  const aad = (orderId) => Buffer.from(JSON.stringify([appId, template, orderId]));
  function seal(openid, orderId) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(orderId));
    const body = Buffer.concat([cipher.update(openid, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }
  function recipient(job) {
    const b = Buffer.from(job.recipient, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    decipher.setAAD(aad(job.order_id));
    decipher.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([decipher.update(b.subarray(28)), decipher.final()]).toString('utf8');
  }
  async function post(path, body) {
    const res = await fetchImpl('https://api.weixin.qq.com/cgi-bin/' + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('微信接口未确认');
    return res.json();
  }
  async function token() {
    if (cached && cached.expires > clock()) return cached.token;
    const data = await post('stable_token', {
      grant_type: 'client_credential',
      appid: appId,
      secret,
      force_refresh: false,
    });
    if (
      typeof data?.access_token !== 'string' ||
      !data.access_token ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0
    )
      throw new Error('微信凭证暂不可用');
    cached = {
      token: data.access_token,
      expires: clock() + Math.max(0, data.expires_in - 120) * 1000,
    };
    return cached.token;
  }
  async function send(job) {
    if (job.template !== template || clock() - job.delivered > 30 * 60 * 1000)
      return { state: 'failed', reason: 'expired_or_changed' };
    let touser;
    try {
      touser = recipient(job);
    } catch {
      return { state: 'failed', reason: 'recipient' };
    }
    const values = {
      time: new Date(job.delivered + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' '),
      character_string: job.order_id.replaceAll('-', '').slice(-32),
      thing: '您的订单已送达',
      phrase: '已送达',
    };
    const data = Object.fromEntries(
      fields.map((name) => [name, { value: values[name.replace(/\d+$/, '')] }])
    );
    let access;
    try {
      access = await token();
    } catch {
      return { state: 'retry', reason: 'token' };
    }
    let code;
    try {
      const reply = await post(
        'message/subscribe/send?access_token=' + encodeURIComponent(access),
        {
          touser,
          template_id: template,
          page: 'pages/detail/index?id=' + encodeURIComponent(job.order_id),
          miniprogram_state: 'trial',
          lang: 'zh_CN',
          data,
        }
      );
      code = reply?.errcode;
    } catch {
      return { state: 'unknown', reason: 'transport' };
    }
    if (code === 0) return { state: 'sent' };
    if (!Number.isInteger(code)) return { state: 'unknown', reason: 'unconfirmed' };
    if ([40001, 40014, 42001].includes(code)) cached = null;
    return {
      state: [40001, 40014, 42001, -1].includes(code) ? 'retry' : 'failed',
      reason: 'wx_' + code,
    };
  }
  return { template, seal, send };
}
module.exports = { noticeConfig, createNotice };
