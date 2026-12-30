const https = require('node:https');
const fs = require('node:fs');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { createServer } = require('../server');
const { Store } = require('../server/domain');
const { Repository } = require('../server/repository');
const { probe } = require('../scripts/staging');
const { publicSettings } = require('../server/staging');
const { wechatIdentity } = require('../server/wechat');
const env = { WECHAT_APP_ID: 'wx0123456789abcdef', STORE_API_ORIGIN: 'https://shop.example.org' };
const config = JSON.parse(fs.readFileSync(0, 'utf8'));
async function test() {
  const repo = new Repository();
  const wechat = wechatIdentity({
    appId: env.WECHAT_APP_ID,
    secret: 'dummy',
    fetchImpl: async () => {
      throw new Error('mock');
    },
  });
  const store = new Store(repo);
  const backend = createServer({
    store,
    wechat,
    environmentId: publicSettings(env).client.storagePrefix,
  });
  const tls = https.createServer(config, backend.listeners('request')[0]);
  tls.listen(0, '127.0.0.1');
  await once(tls, 'listening');
  try {
    const connect =
      (ca, servername = 'shop.example.org') =>
      (url, options) =>
        new Promise((resolve, reject) => {
          const req = https.get(
            {
              hostname: '127.0.0.1',
              port: tls.address().port,
              servername,
              ca,
              path: new URL(url).pathname,
              signal: options.signal,
              agent: false,
            },
            (response) => {
              let data = '';
              response.on('data', (buf) => {
                data += buf;
              });
              response.on('end', () =>
                resolve({ ok: response.statusCode === 200, json: () => JSON.parse(data) })
              );
            }
          );
          req.on('error', reject);
        });
    await probe(env, connect(config.cert));
    await assert.rejects(probe(env, connect(undefined)), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    await assert.rejects(probe(env, connect(config.cert, 'wrong.example.org')), {
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
    console.log('PASS TLS loopback: valid /health + /readyz, untrusted and wrong host rejected');
  } finally {
    tls.close();
    repo.close();
  }
}
test().catch((err) => {
  console.error(err.code, err.message);
  process.exitCode = 1;
});
