const { readFileSync, mkdirSync, existsSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { execFileSync } = require('node:child_process');
const dir =
  process.env.WECHAT_COMPILER_DIR ||
  'D:/微信web开发者工具/resources/app.asar.unpacked/node_modules/wcc-exec';
const config = JSON.parse(readFileSync('miniprogram/app.json', 'utf8'));
mkdirSync('.qa', { recursive: true });
const files = config.pages.map((p) => `${p}.wxml`);
try {
  execFileSync(join(dir, 'wcc.exe'), ['-o', resolve('.qa/templates.js'), ...files], {
    cwd: resolve('miniprogram'),
    stdio: 'pipe',
  });
  console.log(`PASS: 微信WXML编译器通过 ${files.length} 个页面`);
} catch (e) {
  process.stderr.write(e.stderr || e.message);
  process.exit(1);
}
const styles = ['app.wxss', ...config.pages.map((p) => `${p}.wxss`)].filter((p) =>
  existsSync(join('miniprogram', p))
);
try {
  execFileSync(join(dir, 'wcsc.exe'), ['-o', resolve('.qa/styles.js'), ...styles], {
    cwd: resolve('miniprogram'),
    stdio: 'pipe',
  });
  console.log(`PASS: 微信WXSS编译器通过 ${styles.length} 个样式文件`);
} catch (e) {
  process.stderr.write(e.stderr || e.message);
  process.exit(1);
}
