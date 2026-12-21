// 测试页需要 React 18 的 UMD 构建（与 DSH 下发给插件的同一个大版本）。缺失时从公共 CDN 下载到
// test/vendor/（已 gitignore）；也可以手动把两个文件放进去。ZUI_REACT_18_UMD 可指向本地镜像。
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const vendor = path.join(__dirname, 'vendor');
const mirror = (process.env.ZUI_REACT_18_UMD || 'https://unpkg.com').replace(/\/$/, '');
const files = [
  [
    'react.production.min.js',
    'd949f1c3687aedadcedac85261865f29b17cd273997e7f6b2bfc53b2f9d4c4dd',
    mirror + '/react@18.3.1/umd/react.production.min.js',
    'https://registry.npmmirror.com/react/18.3.1/files/umd/react.production.min.js',
  ],
  [
    'react-dom.production.min.js',
    '35f4f974f4b2bcd44da73963347f8952e341f83909e4498227d4e26b98f66f0d',
    mirror + '/react-dom@18.3.1/umd/react-dom.production.min.js',
    'https://registry.npmmirror.com/react-dom/18.3.1/files/umd/react-dom.production.min.js',
  ],
];

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function ensure() {
  fs.mkdirSync(vendor, { recursive: true });
  for (const [name, expectedSha, primary, fallback] of files) {
    const target = path.join(vendor, name);
    if (fs.existsSync(target) && fs.statSync(target).size > 5000) {
      const actual = sha256(fs.readFileSync(target));
      if (actual === expectedSha) continue;
      process.stdout.write(`checksum mismatch for ${name} (expected ${expectedSha}, got ${actual}); re-downloading\n`);
    }
    let done = false;
    for (const url of [primary, fallback]) {
      try {
        process.stdout.write('downloading ' + url + '\n');
        const response = await fetch(url);
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length < 5000) throw new Error('suspiciously small');
        const actual = sha256(buffer);
        if (actual !== expectedSha) throw new Error(`SHA-256 mismatch (expected ${expectedSha}, got ${actual})`);
        fs.writeFileSync(target, buffer);
        done = true;
        break;
      } catch (error) {
        process.stdout.write('  failed: ' + error.message + '\n');
      }
    }
    if (!done) {
      console.error('could not fetch ' + name + ': put it into test/vendor/ manually');
      process.exit(1);
    }
  }
}

module.exports = { ensure };
if (require.main === module) ensure();
