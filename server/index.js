const http = require('node:http');
const { spawn } = require('node:child_process');
const { paths, prepareLive, markLive } = require('./db/maintenance');
const { join } = require('node:path');
const { Repository } = require('./repository');
const { Store } = require('./domain');
const { BusinessError } = require('./errors');
const { readBody, handler } = require('./http');
const { createSessions } = require('./sessions');
const { fromEnvironment } = require('./wechat');
const media = require('./media');
const { staging, publicSettings } = require('./staging');
const outbox = require('./db/outbox');
const { backupHealth } = require('./db/offsite');
const { createNotice } = require('./notice');

function createServer({
  store,
  ownerKey = '',
  clock = Date.now,
  wechat = null,
  deliveryTemplate = '',
  enrollOnly = false,
  notice = null,
  environmentId = '',
  ops,
  ready = () => true,
  log,
} = {}) {
  if (deliveryTemplate && (!wechat || !/^[a-zA-Z0-9_-]{10,128}$/.test(deliveryTemplate)))
    throw new Error('送达模板联调需要微信登录模式和有效模板编号');
  if (notice && (!wechat?.confirmRecipient || deliveryTemplate))
    throw new Error('发送提醒需单独启用微信登录与模板');
  const subscription = notice ? { template: notice.template } : deliveryTemplate;
  const sessions = createSessions({ repo: store.repo, ownerKey, clock, wechat });
  const route = async (req, path, send) => {
    const method = req.method;
    if (method === 'GET' && path === '/health')
      return send(200, {
        ok: true,
        mode: environmentId ? 'staging' : 'local-development',
        environmentId: environmentId || undefined,
        authMode: wechat ? 'wechat' : 'local',
        paymentMode: 'cod',
        version: require('../package.json').version,
        realPayments: false,
      });
    if (method === 'GET' && path === '/readyz') {
      let ok = false;
      try {
        ok = !!ready() && !!store.repo.db.prepare('SELECT 1 FROM store_config WHERE id=1').get();
      } catch {}
      return send(ok ? 200 : 503, { ok });
    }
    if (
      enrollOnly &&
      ![
        '/api/wechat/session',
        '/api/wechat/account',
        '/api/session/logout',
        '/api/catalog',
      ].includes(path)
    )
      throw new BusinessError('正在配置店主账号，暂未开放体验', 403);
    if (method === 'GET' && path === '/api/catalog')
      return send(
        200,
        enrollOnly
          ? {
              settings: { enabled: false },
              closed: '配置店主账号中',
              products: [],
              slots: [],
              ready: false,
            }
          : store.catalog()
      );
    if (method === 'POST' && path === '/api/dev/session')
      return send(200, sessions.localLogin(await readBody(req), req.socket.remoteAddress));
    if (method === 'POST' && path === '/api/wechat/session') {
      const login = await readBody(req);
      if (enrollOnly && login.role !== 'customer')
        throw new BusinessError('取号期间不开放店主登录', 403);
      return send(200, await sessions.wechatLogin(login));
    }
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    // 先读完正文再检查会话，避免未完成的写请求在店主退出后生效。
    const data = ['POST', 'PUT'].includes(method)
      ? await readBody(req, path === '/api/media' ? 4200000 : 65536)
      : {};
    const actor = sessions.authenticate(token);
    if (method === 'GET' && path === '/api/wechat/account' && wechat && actor.role === 'customer')
      return send(200, { id: actor.id });
    if (method === 'POST' && path === '/api/session/logout') {
      store.duty.leave(actor);
      return send(200, sessions.logout(token));
    }
    if (method === 'POST' && path === '/api/admin/duty')
      return send(200, store.confirmDuty(actor, data.ticket));
    if (method === 'POST' && path === '/api/orders/progress')
      return send(200, store.progress(actor, data.ids));
    if (method === 'POST' && path === '/api/dev/upgrade')
      return send(200, sessions.upgrade(token, actor));
    if (method === 'POST' && path === '/api/media')
      return send(201, media.upload(store.repo, actor, data));
    const mediaMatch = path.match(/^\/api\/media\/([a-f0-9-]+)$/);
    if (method === 'GET' && mediaMatch)
      return send(200, media.read(store.repo, actor, mediaMatch[1]));
    if (method === 'GET' && path === '/api/admin/workbench') {
      const result = store.workbench(actor);
      if (ops) result.ops = ops();
      return send(200, result);
    }
    if (method === 'GET' && (path === '/api/admin/ledger' || path === '/api/history')) {
      if (path === '/api/admin/ledger' && actor.role !== 'owner')
        throw new BusinessError('仅店主可操作', 403);
      const query = new URL(req.url, 'http://localhost').searchParams;
      return send(
        200,
        store.history(actor, {
          before: query.get('before') || '',
          filter: query.get('filter') || 'all',
          limit: query.has('limit') ? Number(query.get('limit')) : 20,
        })
      );
    }
    const single = path.match(/^\/api\/orders\/([^/]+)$/);
    if (method === 'GET' && single) return send(200, store.detail(actor, single[1], subscription));
    if (method === 'GET' && path === '/api/admin/tasks') return send(200, store.tasks(actor));
    if (method === 'GET' && path === '/api/orders') return send(200, store.list(actor));
    if (method === 'POST' && path === '/api/orders/resolve') {
      return send(200, store.resolveSubmission(actor, data.key));
    }
    if (method === 'POST' && path === '/api/orders') return send(201, store.create(actor, data));
    let match = path.match(/^\/api\/orders\/([^/]+)\/([^/]+)$/);
    if (method === 'POST' && match) {
      if (match[2] === 'subscribe-delivery') {
        if (!notice) return send(200, store.subscribe(actor, match[1], subscription, data));
        if (actor.role !== 'customer') throw new BusinessError('请使用下单顾客身份操作', 403);
        const choice = store.detail(actor, match[1], subscription).subscription;
        if (
          !choice ||
          data.trial !== false ||
          data.result !== 'accept' ||
          data.template !== choice.template
        )
          throw new BusinessError('请核对订单和订阅模板', 409);
        const openid = await wechat.confirmRecipient(data.code, actor.id);
        // 网络等待期间顾客可能退出或订单已结束，重新验证会话和订单。
        return send(
          200,
          store.subscribe(
            sessions.authenticate(token),
            match[1],
            subscription,
            data,
            notice.seal(openid, match[1])
          )
        );
      }
      if (match[2] === 'resolve')
        return send(200, store.resolveOperation(actor, match[1], data.action, data.key));
      if (match[2] === 'aftersale') media.verifyPhotos(store.repo, actor, data.photos);
      return send(200, store.action(actor, match[1], match[2], data));
    }
    if (method === 'GET' && path === '/api/admin') return send(200, store.admin(actor));
    if (method === 'PUT' && path === '/api/admin/settings')
      return send(200, store.settings(actor, data));
    if (method === 'POST' && path === '/api/admin/products')
      return send(200, store.product(actor, data));
    match = path.match(/^\/api\/admin\/refunds\/([^/]+)\/dev-result$/);
    if (method === 'POST' && match)
      throw new BusinessError('已改为当面付款，模拟退款接口已停用', 410);
    throw new BusinessError('接口不存在', 404);
  };
  return http.createServer(handler(route, log));
}
if (require.main === module) {
  if (process.env.NODE_ENV === 'production')
    throw new Error('仅开放本地和体验环境，真实微信与部署验证完成前禁止生产启动');
  const env = process.env;
  const stage =
    process.argv.includes('--staging') || require('../package.json').stagingOnly
      ? staging(env)
      : null;
  if (
    !stage &&
    ((env.STORE_ENV && env.STORE_ENV !== 'local') ||
      env.WECHAT_DELIVERY_TEMPLATE ||
      env.STORE_BACKUP_HOST)
  )
    throw new Error('请使用 start:staging 启动体验环境');
  const wechat = fromEnvironment(env);
  const notice =
    stage?.notice && !stage.enrolling
      ? createNotice({ ...stage.notice, appId: env.WECHAT_APP_ID, secret: env.WECHAT_APP_SECRET })
      : null;
  const database = paths();
  const migrated = prepareLive(database);
  const repo = new Repository(database.live);
  markLive(database);
  if (migrated) console.log('已迁移门店副本，原库保留', database.live);
  const store = new Store(repo);
  if (
    stage?.enrolling &&
    repo.run(
      (s) =>
        s.settings.enabled || !!s.db.prepare('SELECT 1 FROM orders WHERE active=1 LIMIT 1').get()
    )
  ) {
    repo.close();
    throw new Error('取号模式禁止使用正在营业或仍有配送任务的门店库');
  }
  const worker = notice ? outbox.worker(repo.db, notice) : null;
  let lastSweep = Date.now();
  // 完整性检查在独立进程进行，避免备份工作阻塞小程序请求。
  let backingUp = false;
  function autoBackup() {
    if (backingUp || database.live === ':memory:') return;
    backingUp = true;
    const child = spawn(
      process.execPath,
      [join(__dirname, '..', 'scripts', 'database.js'), 'daily'],
      {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'inherit'],
      }
    );
    child.on('error', () => console.error('无法启动备份进程，请手动执行 db:backup'));
    child.on('close', (code) => {
      backingUp = false;
      if (code !== 0) console.error('自动备份失败，请检查磁盘并执行 db:backup');
    });
  }
  const backupTimer = setInterval(autoBackup, 3600000);
  const server = createServer({
    store,
    wechat,
    notice,
    enrollOnly: stage?.enrolling,
    environmentId: stage ? publicSettings(env).client.storagePrefix : '',
    ready: () => Date.now() - lastSweep < 10000,
    ops: stage
      ? () => ({
          backup: backupHealth(database.live, stage.offsite, Date.now()),
          notices: outbox.summary(repo.db, Date.now()),
          noticeEnabled: !!notice,
        })
      : null,
    deliveryTemplate: process.env.WECHAT_DELIVERY_TRIAL_TEMPLATE || '',
    ownerKey: process.env.DEV_OWNER_KEY || '',
  });
  const timer = setInterval(() => {
    try {
      store.sweep();
      lastSweep = Date.now();
    } catch (e) {
      console.error('订单超时检查失败');
    }
  }, 1000);
  const noticeTimer =
    worker &&
    setInterval(() => worker.tick().catch(() => console.error('提醒任务异常，请检查数据库')), 2000);
  server.listen(Number(process.env.PORT || 8787), '127.0.0.1', () => {
    console.log(
      (stage ? '体验版服务' : '本地开发服务') +
        ' http://127.0.0.1:' +
        server.address().port +
        ' · 不产生真实支付'
    );
    autoBackup();
  });
  function stop() {
    clearInterval(timer);
    clearInterval(backupTimer);
    clearInterval(noticeTimer);
    server.close(async () => {
      try {
        await worker?.idle();
      } catch {
        console.error('提醒任务结果待核对');
      }
      repo.close();
      process.exit(0);
    });
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
module.exports = { createServer };
