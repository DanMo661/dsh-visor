// 测试台总入口：静态门禁（lint.cjs）+ 六套浏览器用例 + Host 半部单测。任何一项失败即非零退出。
// 用法：node test/run.cjs              （被测插件默认是仓库里的 client.js）
//       ZUI_CLIENT=<路径\\client.js> node test/run.cjs   （指向任意副本，例如新 clone 的那一份）
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');
const { ensure } = require('./setup.cjs');

(async () => {
  await ensure();
  const lint = spawnSync(process.execPath, [path.join(__dirname, 'lint.cjs')], { encoding: 'utf8', stdio: 'inherit' });
  let failed = lint.status === 0 ? 0 : 1;
  for (const suite of ['test-host.cjs', 'test-tps.cjs', 'test-dock.cjs', 'test-quota.cjs', 'test-tool.cjs', 'test-toolcard.cjs', 'test-perm.cjs', 'test-model.cjs']) {
    const run = spawnSync(process.execPath, [path.join(__dirname, suite)], { encoding: 'utf8' });
    const lines = (run.stdout + run.stderr).split(/\r?\n/).filter((line) => /^(PASS|FAIL|\d+\/\d+ passed|Error|TypeError|\s{3,})/.test(line));
    process.stdout.write('===== ' + suite + '\n' + lines.join('\n') + '\n');
    if (run.status !== 0) failed += 1;
  }
  process.stdout.write('\nclient under test: ' + (process.env.ZUI_CLIENT || path.join(__dirname, '..', 'client.js')) + '\n');
  process.stdout.write(failed === 0 ? 'ALL SUITES PASSED\n' : failed + ' check(s) FAILED\n');
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error(error);
  process.exit(2);
});
