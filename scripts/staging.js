const fs = require('node:fs');
const { join, resolve, extname } = require('node:path');
const { publicSettings, staging } = require('../server/staging');
const root = resolve(__dirname, '..');
function build(env, output = join(root, 'dist')) {
  const { appId, client } = publicSettings(env);
  fs.mkdirSync(output, { recursive: true });
  const folder = fs.mkdtempSync(join(output, 'staging-'));
  const app = join(folder, 'client');
  const backend = join(folder, 'backend');
  // 仅打包运行文件，排除本地项目设置、环境文件、数据与符号链接。
  function copy(dir, dest, allowed) {
    const src = join(root, dir);
    fs.cpSync(src, join(dest, dir), {
      recursive: true,
      filter(f) {
        const stat = fs.lstatSync(f);
        const name = require('node:path').basename(f);
        return (
          !stat.isSymbolicLink() &&
          !name.startsWith('.') &&
          (stat.isDirectory() ? name !== 'data' : stat.isFile() && allowed.includes(extname(f)))
        );
      },
    });
  }
  copy('miniprogram', app, ['.js', '.json', '.wxss', '.wxml', '.png']);
  fs.writeFileSync(
    join(app, 'miniprogram', 'config.js'),
    'module.exports = ' + JSON.stringify(client, null, 2) + ';\n'
  );
  fs.writeFileSync(
    join(app, 'project.config.json'),
    JSON.stringify(
      {
        appid: appId,
        miniprogramRoot: 'miniprogram/',
        compileType: 'miniprogram',
        projectname: 'store-staging',
        setting: {
          urlCheck: true,
          es6: true,
          enhance: true,
          minified: true,
          uploadWithSourceMap: false,
        },
      },
      null,
      2
    )
  );
  copy('server', backend, ['.js']);
  fs.mkdirSync(join(backend, 'deploy'));
  for (const name of ['Caddyfile.example', 'staging.env.example', 'store-staging.service']) {
    fs.copyFileSync(join(root, 'deploy', name), join(backend, 'deploy', name));
  }
  fs.mkdirSync(join(backend, 'scripts'));
  for (const f of ['scripts/database.js', 'scripts/staging.js'])
    fs.copyFileSync(join(root, f), join(backend, f));
  const { name, version, engines, scripts } = require('../package.json');
  const runtimeScripts = Object.fromEntries(
    Object.entries(scripts).filter(
      ([name]) =>
        name.startsWith('db:') || ['preflight', 'start:staging', 'probe:staging'].includes(name)
    )
  );
  fs.writeFileSync(
    join(backend, 'package.json'),
    JSON.stringify(
      {
        name,
        version,
        engines,
        private: true,
        stagingOnly: true,
        scripts: { start: scripts['start:staging'], ...runtimeScripts },
      },
      null,
      2
    )
  );
  return folder;
}
async function probe(env, fetchImpl = fetch) {
  const { client } = publicSettings(env);
  const read = async (path) => {
    const r = await fetchImpl(client.baseUrl + path, {
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error('HTTPS 探测未通过，请检查服务状态');
    return r.json();
  };
  const info = await read('/health');
  if (
    !info.ok ||
    info.mode !== 'staging' ||
    info.authMode !== 'wechat' ||
    info.paymentMode !== 'cod' ||
    info.version !== require('../package.json').version ||
    info.environmentId !== client.storagePrefix
  )
    throw new Error('体验服务版本、身份或目标环境不一致');
  if ((await read('/readyz')).ok !== true) throw new Error('数据库或订单超时检查异常');
}
async function main(cmd, env) {
  if (cmd === 'check') {
    const { notice, offsite, enrolling } = staging(env);
    console.log(
      '体验版配置格式通过。' +
        (enrolling ? '仅开放店主取号。' : '已配置店主名单。') +
        '发送提醒' +
        (notice ? '已配置' : '关闭') +
        '，异机备份' +
        (offsite ? '已配置' : '关闭') +
        '。尚未验证外部连接。'
    );
  } else if (cmd === 'build') {
    console.log('体验版目录', build(env));
  } else if (cmd === 'probe') {
    await probe(env);
    console.log('HTTPS、服务版本、环境、数据库与超时检查探测通过');
  } else throw new Error('请选择 check、build 或 probe');
}
if (require.main === module)
  main(process.argv[2], process.env).catch((e) => {
    console.error(
      process.argv[2] === 'probe'
        ? '体验版探测失败，请核对域名、证书、版本与服务就绪状态'
        : e.message
    );
    process.exitCode = 1;
  });
module.exports = { build, probe };
