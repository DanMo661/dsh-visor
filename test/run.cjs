// 测试台总入口：静态门禁（lint.cjs）+ Host 单测（额度 + 工作流）+ 全部浏览器回归套件。任何一项失败即非零退出。
// 用法：node test/run.cjs              （被测插件默认是仓库里的 client.js）
//       ZUI_CLIENT=<路径\\client.js> node test/run.cjs   （指向任意副本，例如新 clone 的那一份）
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ensure } = require('./setup.cjs');

function cleanupProfiles() {
  for (const entry of fs.readdirSync(__dirname, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('profile-')) continue;
    try {
      fs.rmSync(path.join(__dirname, entry.name), { recursive: true, force: true });
    } catch {
      /* ignore locked files */
    }
  }
}

(async () => {
  await ensure();
  cleanupProfiles();
  let failed = 0;
  try {
    const lint = spawnSync(process.execPath, [path.join(__dirname, 'lint.cjs')], { encoding: 'utf8', stdio: 'inherit' });
    if (lint.status !== 0) failed += 1;

    const host = spawnSync(process.execPath, [path.join(__dirname, 'test-host.cjs')], { encoding: 'utf8' });
    const hostLines = (host.stdout + host.stderr).split(/\r?\n/).filter((line) => /^(PASS|FAIL|\d+\/\d+ passed|Error|TypeError|\s{3,})/.test(line));
    process.stdout.write('===== test-host.cjs\n' + hostLines.join('\n') + '\n');
    if (host.status !== 0) failed += 1;

    const wfHostDir = path.join(__dirname, 'workflows-host');
    const wfHostFiles = fs.readdirSync(wfHostDir)
      .filter((name) => name.endsWith('.test.js'))
      .sort()
      .map((name) => path.join(wfHostDir, name));
    const wfHost = spawnSync(process.execPath, ['--test', ...wfHostFiles], { encoding: 'utf8' });
    const wfHostLines = (wfHost.stdout + wfHost.stderr).split(/\r?\n/).filter((line) => /^(not ok |# (?:tests|pass|fail|cancelled|skipped)|Error|AssertionError)/.test(line));
    process.stdout.write('===== workflows-host (' + wfHostFiles.length + ' files)\n' + wfHostLines.join('\n') + '\n');
    if (wfHost.status !== 0) {
      if (wfHostLines.length === 0) process.stdout.write(wfHost.stdout + wfHost.stderr + '\n');
      failed += 1;
    }

    for (const suite of ['test-tps.cjs', 'test-dock.cjs', 'test-quota.cjs', 'test-tool.cjs', 'test-toolcard.cjs', 'test-perm.cjs', 'test-model.cjs', 'test-workflows.cjs']) {
      const run = spawnSync(process.execPath, [path.join(__dirname, suite)], { encoding: 'utf8' });
      const lines = (run.stdout + run.stderr).split(/\r?\n/).filter((line) => /^(PASS|FAIL|\d+\/\d+ passed|Error|TypeError|\s{3,})/.test(line));
      process.stdout.write('===== ' + suite + '\n' + lines.join('\n') + '\n');
      if (run.status !== 0) failed += 1;
    }
  } finally {
    cleanupProfiles();
  }
  process.stdout.write('\nclient under test: ' + (process.env.ZUI_CLIENT || path.join(__dirname, '..', 'client.js')) + '\n');
  process.stdout.write(failed === 0 ? 'ALL SUITES PASSED\n' : failed + ' check(s) FAILED\n');
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  cleanupProfiles();
  console.error(error);
  process.exit(2);
});
