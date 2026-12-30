const fs = require('node:fs');
const { join, dirname, basename } = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  createHash,
} = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { verify, restore, fingerprint, backupName, dailyBackup } = require('./maintenance');

function offsiteConfig(env) {
  const { STORE_BACKUP_HOST: host, STORE_BACKUP_DIR: dir, STORE_BACKUP_KEY: key } = env;
  if (!host && !dir && !key) return null;
  if (
    !/^(?:[a-z_][a-z0-9_-]*@)?[a-z0-9][a-z0-9.-]*$/i.test(host || '') ||
    !/^(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)+$/.test(dir || '') ||
    !/^[a-f0-9]{64}$/i.test(key || '') ||
    /^([a-f0-9])\1+$/i.test(key)
  )
    throw new Error('请配置有效的异机主机、绝对目录与独立的 32 字节备份密钥');
  return { host, dir, key: Buffer.from(key, 'hex') };
}
function execute(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      SystemRoot: process.env.SystemRoot,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    },
  });
}
// 仅在独立备份进程中运行。SSH 禁止交互、拒绝未登记的主机，远端只接收密文。
async function upload(file, { host, dir, key }, run = execute) {
  verify(file);
  const name =
    'store-' + new Date().toISOString().slice(0, 10) + '-' + randomUUID() + '.sqlite.enc';
  const temp = join(dirname(file), name);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const remote = dir + '/' + name;
  const args = [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'ConnectTimeout=10',
  ];
  fs.writeFileSync(temp, iv, { flag: 'wx', mode: 0o600 });
  try {
    await pipeline(fs.createReadStream(file), cipher, fs.createWriteStream(temp, { flags: 'a' }));
    fs.appendFileSync(temp, cipher.getAuthTag());
    const digest = fingerprint(temp);
    run('scp', [...args, temp, host + ':' + remote]);
    const output = run('ssh', [...args, host, 'sha256sum', remote]);
    if (output.trim().split(/\s+/)[0] !== digest) throw new Error('远端校验失败');
    return name;
  } finally {
    fs.unlinkSync(temp);
  }
}
async function recover(file, target, key) {
  if (!/^[a-f0-9]{64}$/i.test(key || '')) throw new Error('请单独设置 STORE_BACKUP_KEY');
  const length = fs.statSync(file).size;
  if (length <= 28) throw new Error('归档不完整');
  const iv = Buffer.alloc(12),
    tag = Buffer.alloc(16);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, iv, 0, 12, 0);
    fs.readSync(fd, tag, 0, 16, length - 16);
  } finally {
    fs.closeSync(fd);
  }
  fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(join(dirname(target), '.restore-'));
  const temp = join(scratch, 'verified.sqlite');
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
    decipher.setAuthTag(tag);
    try {
      await pipeline(
        fs.createReadStream(file, { start: 12, end: length - 17 }),
        decipher,
        fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 })
      );
    } catch {
      throw new Error('无法解密或校验，请检查归档、密钥和磁盘');
    }
    fs.writeFileSync(temp + '.sha256', fingerprint(temp) + '\n', { mode: 0o600, flag: 'wx' });
    return restore(temp, target);
  } finally {
    for (const f of [temp, temp + '.sha256']) if (fs.existsSync(f)) fs.unlinkSync(f);
    fs.rmdirSync(scratch);
  }
}
function targetId(config) {
  return createHash('sha256')
    .update(config.host + ':' + config.dir)
    .update(config.key)
    .digest('hex');
}
function report(live) {
  try {
    const record = JSON.parse(fs.readFileSync(live + '.ops.json', 'utf8'));
    return record && typeof record === 'object' && !Array.isArray(record) ? record : {};
  } catch {
    return {};
  }
}
function save(live, data) {
  const tmp = live + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, live + '.ops.json');
}
async function daily(live, config, now = Date.now(), run = execute) {
  const state = report(live);
  let step = 'local';
  try {
    const result = dailyBackup(live, now);
    const file = backupName(live, true, now);
    if (result || state.snapshot !== basename(file)) {
      state.snapshot = basename(file);
      state.localAt = result ? now : Math.min(now, Math.floor(fs.statSync(file).mtimeMs));
      delete state.remoteAt;
      delete state.remoteFile;
    }
    if (config) {
      step = 'remote';
      const target = targetId(config);
      if (
        !Number.isSafeInteger(state.remoteAt) ||
        state.remoteAt < state.localAt ||
        state.target !== target
      ) {
        state.remoteFile = await upload(file, config, run);
        state.remoteAt = now;
        state.target = target;
      }
    }
    state.failure = null;
    save(live, state);
    return result;
  } catch {
    state.failure = step;
    save(live, state);
    throw new Error(step === 'local' ? '本机备份失败' : '加密异机备份未确认');
  }
}
function backupHealth(live, config, now) {
  const s = report(live);
  const current = (t) => Number.isSafeInteger(t) && t <= now && now - t < 26 * 3600000;
  if (!current(s.localAt) || s.failure === 'local')
    return { ok: false, label: '本机备份失败、超时或尚未完成' };
  if (!config) return { ok: false, label: '本机已备份 · 未配置异机备份' };
  if (!current(s.remoteAt) || s.failure || s.target !== targetId(config))
    return { ok: false, label: '本机已备份 · 异机备份待核对' };
  return {
    ok: true,
    label:
      '本机与异机备份已校验 · ' +
      new Date(s.remoteAt + 8 * 3600000).toISOString().slice(5, 16).replace('T', ' '),
  };
}
module.exports = { offsiteConfig, upload, recover, daily, backupHealth };
