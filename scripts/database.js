const {
  paths,
  migrate,
  status,
  backup,
  backupName,
  verify,
  restore,
} = require('../server/db/maintenance');
const { daily, recover } = require('../server/db/offsite');
async function run(command, args) {
  const { legacy, live } = paths();
  if (command === 'migrate') {
    if (args.length === 2) return { file: args[1], report: migrate(args[0], args[1]) };
    if (!args.length && legacy) return { file: live, report: migrate(legacy, live) };
    throw new Error('请指定旧库路径和全新目标路径');
  }
  if (command === 'status' && args.length <= 1) return status(args[0] || live);
  if (command === 'backup' && args.length <= 1) {
    const file = args[0] || backupName(live);
    return { file, report: backup(live, file) };
  }
  if (command === 'recover' && args.length === 2)
    return { file: args[1], report: await recover(args[0], args[1], process.env.STORE_BACKUP_KEY) };
  if (command === 'daily' && !args.length) {
    const config =
      process.env.STORE_ENV === 'staging'
        ? require('../server/staging').staging(process.env).offsite
        : null;
    return daily(live, config);
  }
  if (command === 'verify' && args.length === 1) return verify(args[0]);
  if (command === 'restore' && args.length === 2)
    return { file: args[1], report: restore(args[0], args[1]) };
  throw new Error('参数有误，请查看 docs/phase3.md 中的命令格式');
}

run(process.argv[2], process.argv.slice(3))
  .then((result) => {
    if (result) console.log(JSON.stringify(result, null, 2));
  })
  .catch((error) => {
    console.error(
      '数据库操作未完成',
      error instanceof SyntaxError ? '数据格式错误' : error.message
    );
    process.exitCode = 1;
  });
