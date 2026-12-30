const { readdirSync, readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
function walk(dir) {
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (['data', 'node_modules', '.git'].includes(file.name)) continue;
    const path = join(dir, file.name);
    if (file.isDirectory()) walk(path);
    else if (path.endsWith('.js'))
      execFileSync(process.execPath, ['--check', path], { stdio: 'pipe' });
    else if (path.endsWith('.json')) JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  }
}
const app = JSON.parse(readFileSync('miniprogram/app.json', 'utf8'));
for (const page of app.pages) {
  for (const ext of ['js', 'json', 'wxml']) {
    const path = join('miniprogram', `${page}.${ext}`);
    if (!existsSync(path)) throw new Error(`页面缺少必要文件：${path}`);
  }
}
walk('miniprogram');
walk('server');
walk('tests');
walk('scripts');
execFileSync(process.execPath, ['--check', 'docs/architecture-review/replay.cjs'], {
  stdio: 'pipe',
});
for (const file of ['package.json', 'package-lock.json', '.prettierrc.json'])
  JSON.parse(readFileSync(file, 'utf8'));
const manifest = require('../package.json');
const lock = require('../package-lock.json');
if (lock.version !== manifest.version || lock.packages[''].version !== manifest.version)
  throw new Error('软件版本与依赖清单不一致');

console.log('PASS: 页面文件完整性、JavaScript语法和JSON配置');
