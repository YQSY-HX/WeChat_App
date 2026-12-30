const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve } = require('node:path');

const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const { randomBytes } = require('node:crypto');
const { Repository } = require('../server/repository');
const { Store } = require('../server/domain');
const { createServer } = require('../server');
const { staging, publicSettings } = require('../server/staging');
const { build, probe } = require('../scripts/staging');
const { daily, backupHealth, recover } = require('../server/db/offsite');
const { fingerprint, backup, restore, status } = require('../server/db/maintenance');
function setup(t) {
  const qa = resolve(__dirname, '..', '.qa');
  fs.mkdirSync(qa, { recursive: true });
  const dir = fs.mkdtempSync(join(qa, 'store-stage-test-'));
  // Windows 必须先释放子进程工作目录、SQLite 和 WAL 句柄。
  const cleanup = [];
  t.after(async () => {
    try {
      for (const release of cleanup) await release();
    } finally {
      if (
        require('node:path').dirname(dir) !== qa ||
        !require('node:path').basename(dir).startsWith('store-stage-test-')
      )
        throw new Error('无效的测试路径');
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const appId = 'wx0123456789abcdef';
  const env = {
    STORE_ENV: 'staging',
    STORE_AUTH_MODE: 'wechat',
    WECHAT_APP_ID: appId,
    STORE_API_ORIGIN: 'https://shop.example.org',
    WECHAT_APP_SECRET: 'mockSecretValueOnlyForTest987654',
    WECHAT_OWNER_OPENIDS: 'mockOwnerOnlyForTest012345',
    STORE_DB: join(dir, 'stage-' + appId + '.sqlite'),
    WECHAT_DELIVERY_TEMPLATE: 'example_template_only',
    WECHAT_DELIVERY_FIELDS: 'thing1,time2,phrase5',
    WECHAT_NOTICE_KEY: randomBytes(32).toString('hex'),
    STORE_BACKUP_HOST: 'backup@archive',
    STORE_BACKUP_DIR: '/srv/store',
    STORE_BACKUP_KEY: randomBytes(32).toString('hex'),
  };
  return { dir, env, cleanup };
}
test('体验版严格校验环境和独立数据库，缺项时拒绝启用发送或上传', (t) => {
  const { env } = setup(t);
  assert.ok(staging(env).notice);
  for (const patch of [
    { STORE_AUTH_MODE: 'local' },
    { STORE_ENV: 'local' },
    { DEV_OWNER_KEY: 'test' },
    { NODE_ENV: 'production' },
    { WECHAT_APP_ID: 'touristappid' },
    { WECHAT_APP_SECRET: '' },
    { WECHAT_OWNER_OPENIDS: '' },
    { STORE_DB: resolve('store.v1.sqlite') },
    { WECHAT_DELIVERY_FIELDS: 'name1' },
    { WECHAT_DELIVERY_FIELDS: 'thing1,thing1' },
    { WECHAT_NOTICE_KEY: '' },
    { WECHAT_DELIVERY_TRIAL_TEMPLATE: 'test' },
    { STORE_BACKUP_HOST: '-o' },
    { STORE_BACKUP_HOST: 'user@server;echo' },
    { STORE_BACKUP_DIR: '/tmp/../samples' },
    { STORE_BACKUP_DIR: '/tmp dir' },
    { STORE_BACKUP_KEY: env.WECHAT_NOTICE_KEY },
    { PORT: '0' },
  ])
    assert.throws(() => staging({ ...env, ...patch }));
  for (const value of [
    'https://127.0.0.1',
    'http://shop.example.org',
    'https://localhost',
    'https://host.local',
    'https://a.com:1337',
    'https://a.com/p',
    'https://user@a.com',
    'https://a.com/?a=b',
  ])
    assert.throws(() => publicSettings({ ...env, STORE_API_ORIGIN: value }));
  const off = {
    ...env,
    WECHAT_DELIVERY_TEMPLATE: '',
    WECHAT_DELIVERY_FIELDS: '',
    WECHAT_NOTICE_KEY: '',
    STORE_BACKUP_DIR: '',
    STORE_BACKUP_HOST: '',
    STORE_BACKUP_KEY: '',
  };
  assert.deepEqual(staging(off), { notice: null, offsite: null, enrolling: false });
  assert.equal(
    staging({ ...off, WECHAT_OWNER_OPENIDS: '', STORE_ENROLL_ONLY: '1' }).enrolling,
    true
  );
  assert.throws(() => staging({ ...off, STORE_ENROLL_ONLY: '1' }));
  assert.throws(
    () => staging({ ...env, WECHAT_OWNER_OPENIDS: '', STORE_ENROLL_ONLY: '1' }),
    /取号期间/
  );
  assert.equal(
    staging({ ...off, WECHAT_OWNER_OPENIDS: '', WECHAT_OWNER_IDS: 'wx-' + 'ac'.repeat(32) })
      .enrolling,
    false
  );
});
test('体验版前后端独立打包，排除私有配置、环境密钥、现场数据及本地认证缓存', (t) => {
  const { env, dir } = setup(t);
  const folder = build(env, dir);
  const client = join(folder, 'client');
  const project = require(join(client, 'project.config.json'));
  assert.equal(project.setting.urlCheck, true);
  assert.equal(project.appid, env.WECHAT_APP_ID);
  const config = require(join(client, 'miniprogram/config.js'));
  assert.deepEqual(config, publicSettings(env).client);
  assert.notEqual(
    config.storagePrefix,
    publicSettings({ ...env, STORE_API_ORIGIN: 'https://other.example.org' }).client.storagePrefix
  );
  assert.equal(require('../miniprogram/config').authMode, 'local');
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    assert.doesNotMatch(entry.name, /private|sqlite|dev-owner|^data$|^\.env/);
    if (!entry.isFile()) continue;
    const source = fs.readFileSync(join(entry.parentPath, entry.name), 'utf8');
    for (const value of [
      env.WECHAT_APP_SECRET,
      env.WECHAT_OWNER_OPENIDS,
      env.STORE_BACKUP_KEY,
      env.WECHAT_NOTICE_KEY,
    ])
      assert.equal(source.includes(value), false);
  }
  assert.equal(typeof require(join(folder, 'backend/server')).createServer, 'function');
  const cwd = join(folder, 'backend');
  const manifest = require(join(cwd, 'package.json'));
  assert.equal(manifest.scripts.start, manifest.scripts['start:staging']);
  const denied = spawnSync(process.execPath, ['server/index.js'], {
    cwd,
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
    timeout: 4000,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /STORE_ENV/);
  assert.equal(fs.existsSync(join(cwd, 'server/data')), false);
});
test(
  '打包服务可在隔离端口启动，关闭接单，拒绝开发登录，生成独立备份，探测校验版本及环境',
  { timeout: 20000 },
  async (t) => {
    const { dir, env, cleanup } = setup(t);
    const cwd = join(build(env, dir), 'backend');
    const listener = require('node:net').createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise((r) => listener.close(r));
    const vars = {
      ...env,
      PORT: String(port),
      STORE_BACKUP_HOST: '',
      STORE_BACKUP_DIR: '',
      STORE_BACKUP_KEY: '',
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
    };
    const preflight = spawnSync(process.execPath, ['scripts/staging.js', 'check'], {
      cwd,
      env: vars,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(preflight.status, 0, preflight.stderr);
    assert.doesNotMatch(preflight.stdout, /mockSecret|mockOwner/);
    const child = spawn(process.execPath, ['server/index.js', '--staging'], {
      cwd,
      env: vars,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    cleanup.push(async () => {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await closed;
    });
    const output = [];
    child.stderr.on('data', (c) => output.push(c.toString()));
    await Promise.race([
      once(child.stdout, 'data'),
      closed.then(() => {
        throw new Error('startup failed ' + output.join(''));
      }),
    ]);
    const base = 'http://127.0.0.1:' + port;
    const local = (url, options) => fetch(base + new URL(url).pathname, options);
    await probe(env, local);
    await assert.rejects(
      probe({ ...env, STORE_API_ORIGIN: 'https://wrong.example.org' }, local),
      /环境/
    );
    const catalog = await (await fetch(base + '/api/catalog')).json();
    assert.equal(catalog.settings.enabled, false);
    assert.equal(catalog.products.length, 0);
    assert.equal(
      (await fetch(base + '/api/dev/session', { method: 'POST', body: '{}' })).status,
      403
    );
    assert.equal((await fetch(base + '/api/admin/workbench')).status, 401);
    for (let i = 0; i < 100 && !fs.existsSync(env.STORE_DB + '.ops.json'); i++) await wait(50);
    assert.equal(JSON.parse(fs.readFileSync(env.STORE_DB + '.ops.json')).failure, null);
    assert.equal(status(env.STORE_DB).orders, 0);
  }
);
test('就绪检查失败仅返回布尔值，阻止探测误报', async (t) => {
  const repo = new Repository();
  t.after(() => repo.close());
  const server = createServer({ store: new Store(repo), ready: () => false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((r) => server.close(r)));
  const reply = await fetch('http://127.0.0.1:' + server.address().port + '/readyz');
  assert.equal(reply.status, 503);
  assert.deepEqual(await reply.json(), { ok: false });
});
function fixture(t) {
  const { dir, env, cleanup } = setup(t);
  const repo = new Repository(env.STORE_DB);
  cleanup.push(() => repo.close());
  const owner = { id: 'store', role: 'owner' };
  const buyer = { id: 'buyer', role: 'customer' };
  const now = Date.parse('2026-10-29T12:00:00+08:00');
  const store = new Store(repo, () => now);
  const product = {
    id: 'p',
    name: '测试日用品',
    price: 100,
    spec: '1件',
    category: '日用',
    stock: 5,
  };
  store.product(owner, product);
  store.settings(owner, {
    version: 0,
    enabled: true,
    name: '测试',
    community: '测试',
    phone: '13800000001',
    buildings: ['1栋'],
  });
  const order = store.create(buyer, {
    key: 'key-backup',
    items: [{ ...product, quantity: 1 }],
    mode: 'now',
    missing: 'refund_missing',
    leaveAtDoor: false,
    address: { name: '测试', phone: '13800000002', building: '1栋', room: '302' },
  });
  const template = 'example_template_only';
  store.subscribe(
    buyer,
    order.id,
    { template },
    { template, trial: false, result: 'accept' },
    'test-recipient'
  );
  repo.saveSession('session-token', { id: buyer.id });
  return {
    dir,
    env,
    now,
    repo,
    store,
    owner,
    order,
    live: env.STORE_DB,
    config: staging(env).offsite,
  };
}
test('快照和恢复都不会重放一次性订阅，原库的已提交任务能在重启后处理', async (t) => {
  const { live, dir, repo, order, store, owner, now } = fixture(t);
  for (const [i, action] of ['accept', 'pick', 'dispatch', 'deliver'].entries())
    store.action(owner, order.id, action, { version: i + 1 });
  const copy = join(dir, 'copy.sqlite'),
    restored = join(dir, 'new.sqlite');
  backup(live, copy);
  restore(copy, restored);
  const count = (db) => db.prepare('SELECT count(*) n FROM delivery_outbox').get().n;
  assert.equal(count(repo.db), 1);
  for (const file of [copy, restored]) {
    const r = new Repository(file);
    try {
      assert.equal(count(r.db), 0);
      assert.equal(r.session('session-token'), null);
    } finally {
      r.close();
    }
  }
  const replacement = new Repository(live);
  try {
    const { worker, summary } = require('../server/db/outbox');
    await worker(replacement.db, { send: async () => ({ state: 'sent' }) }, () => now).tick();
    assert.equal(summary(repo.db, now).sent, 1);
  } finally {
    replacement.close();
  }
});
test('模拟远端收到的密文能完整恢复，错误密钥、文件损坏和覆盖恢复均被拒绝', async (t) => {
  const { dir, env, live, now, config } = fixture(t);
  const archive = join(dir, 'remote.enc');
  let uploads = 0;
  const run = (cmd, args) => {
    assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('BatchMode=yes'));
    if (cmd === 'scp') {
      uploads++;
      fs.copyFileSync(args.at(-2), archive);
      return '';
    }
    assert.equal(cmd, 'ssh');
    return fingerprint(archive) + '  ' + args.at(-1);
  };
  await daily(live, config, now, run);
  await daily(live, config, now + 60000, run);
  assert.equal(uploads, 1);
  assert.ok(!fs.readFileSync(archive).includes('SQLite format'));
  assert.equal(backupHealth(live, config, now + 60000).ok, true);
  assert.equal(backupHealth(live, config, now + 27 * 3600000).ok, false);
  const dest = join(dir, 'verified.sqlite');
  await assert.rejects(recover(archive, dest, 'ab'.repeat(32)), /解密/);
  assert.equal(fs.existsSync(dest), false);
  const report = await recover(archive, dest, env.STORE_BACKUP_KEY);
  assert.equal(report.stock, 4);
  assert.equal(report.orders, 1);
  assert.equal(report.sessions, 0);
  await assert.rejects(recover(archive, dest, env.STORE_BACKUP_KEY), /存在/);
  const bytes = fs.readFileSync(archive);
  bytes[80] ^= 1;
  fs.writeFileSync(archive, bytes);
  await assert.rejects(recover(archive, join(dir, 'damaged.sqlite'), env.STORE_BACKUP_KEY), /解密/);
  assert.equal(fs.existsSync(join(dir, 'damaged.sqlite')), false);
});
test('异机备份传输中断和摘要不符均报告失败，下次检查可重试', async (t) => {
  const { live, config, now } = fixture(t);
  for (const run of [
    () => {
      throw new Error('private host');
    },
    () => 'incorrect',
  ]) {
    await assert.rejects(daily(live, config, now, run), /异机备份未确认/);
    assert.equal(backupHealth(live, config, now).ok, false);
  }
  let hash;
  await daily(live, config, now + 1000, (cmd, args) => {
    if (cmd === 'scp') hash = fingerprint(args.at(-2));
    return hash;
  });
  assert.equal(backupHealth(live, config, now + 1000).ok, true);
  assert.equal(backupHealth(live, null, now + 1000).ok, false);
  const rotated = { ...config, key: randomBytes(32) };
  assert.equal(backupHealth(live, rotated, now + 2000).ok, false);
  let attempts = 0;
  await daily(live, rotated, now + 2000, (cmd, args) => {
    if (cmd === 'scp') {
      attempts++;
      hash = fingerprint(args.at(-2));
    }
    return hash;
  });
  assert.equal(attempts, 1);
  assert.equal(backupHealth(live, rotated, now + 2000).ok, true);
});
