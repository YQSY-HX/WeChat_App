const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
if (process.env.STORE_ENV && process.env.STORE_ENV !== 'local')
  throw new Error('本地启动器仅接受 local 模式，体验版请使用 start:staging');
if (process.env.NODE_ENV === 'production') throw new Error('本地联调启动器不能用于生产环境');
const dir = join(__dirname, '..', 'server', 'data');
const file = join(dir, 'dev-owner-key.txt');
mkdirSync(dir, { recursive: true });
let key = process.env.DEV_OWNER_KEY;
if (process.env.STORE_AUTH_MODE === 'wechat') {
  console.log('微信登录联调模式，开发口令已停用');
  key = '';
} else {
  if (!key) {
    if (existsSync(file)) key = readFileSync(file, 'utf8').trim();
    else {
      key = randomBytes(24).toString('hex');
      writeFileSync(file, key, { mode: 0o600 });
    }
  }
  if (key.length < 16) throw new Error('店主开发口令至少16字符');
  console.log(`店主开发口令文件：${file}（仅本机使用，请勿提交或分享）`);
}
const child = spawn(process.execPath, [join(__dirname, '..', 'server', 'index.js')], {
  env: { ...process.env, DEV_OWNER_KEY: key },
  stdio: 'inherit',
  windowsHide: true,
});
child.on('exit', (code) => process.exit(code || 0));
process.on('SIGINT', () => child.kill('SIGINT'));
process.on('SIGTERM', () => child.kill('SIGTERM'));
