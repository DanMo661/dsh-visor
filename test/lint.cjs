// 静态自查（可当门禁：有真实发现时非零退出）。
// 检查：Visor & Workflows 两套 zh/en 字典 key 对齐；代码里用到的字典 key 都存在；没有没人用的字典 key；
// JS 里引用的 dsc-* / dwf-* 类名都在对应 CSS 里有定义（或属于已知的运行期拼接 / data 属性）；
// WF_CSS 中严禁硬编码颜色字面量（仅允许 --dsw-alias-* 等 token）。
'use strict';
const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(process.env.ZUI_CLIENT || path.join(__dirname, '..', 'client.js'), 'utf8');

const problems = [];
const notes = [];

const wfStartMarker = '// === WORKFLOWS MODULE START ===';
const wfEndMarker = '// === WORKFLOWS MODULE END ===';
const wfStart = source.indexOf(wfStartMarker);
const wfEndIdx = wfStart >= 0 ? source.indexOf(wfEndMarker, wfStart) : -1;
const wfEnd = wfEndIdx >= 0 ? wfEndIdx + wfEndMarker.length : -1;
const visorSource = wfStart >= 0 && wfEnd > wfStart ? source.slice(0, wfStart) + source.slice(wfEnd) : source;
const wfSource = wfStart >= 0 && wfEnd > wfStart ? source.slice(wfStart, wfEnd) : '';

// ---- 1. Visor 字典与 CSS 检查 ----
function dictIn(src, marker, lang) {
  const blockStart = src.indexOf(marker);
  if (blockStart < 0) return new Set();
  const start = src.indexOf(lang + ': {', blockStart);
  if (start < 0) return new Set();
  const end = src.indexOf('\n    },', start);
  return new Set([...src.slice(start, end).matchAll(/'([^']+)':\s*'/g)].map((match) => match[1]));
}

const zh = dictIn(visorSource, 'const DICTS = {', 'zh');
const en = dictIn(visorSource, 'const DICTS = {', 'en');
for (const key of zh) if (!en.has(key)) problems.push(`dictionary key only in zh: ${key}`);
for (const key of en) if (!zh.has(key)) problems.push(`dictionary key only in en: ${key}`);

const cssStart = visorSource.indexOf('const CSS = [');
const cssEnd = visorSource.indexOf("].join('');", cssStart);
const dictStart = visorSource.indexOf('const DICTS = {');
const dictEnd = visorSource.indexOf('const CSS = [');
const js = visorSource.slice(0, dictStart) + visorSource.slice(dictEnd, cssStart) + visorSource.slice(cssEnd);

const literals = new Set([...js.matchAll(/'([a-z][A-Za-z]*(?:\.[A-Za-z-]*)*)+'/g)].map((match) => match[1]));
for (const key of zh) {
  if (literals.has(key)) continue;
  const prefix = key.slice(0, key.lastIndexOf('.') + 1);
  if (literals.has(prefix)) continue;
  problems.push(`dictionary key never referenced: ${key}`);
}
for (const match of js.matchAll(/\bt\('([^']+)'/g)) {
  if (match[1].endsWith('.')) continue;
  if (!zh.has(match[1])) problems.push(`t() references a missing key: ${match[1]}`);
}

const css = visorSource.slice(cssStart, cssEnd);
const defined = new Set([...css.matchAll(/(?<![-\w])(dsc-[a-z0-9-]+)/g)].map((match) => match[1]));
const keyframes = new Set([...css.matchAll(/@keyframes\s+(dsc-[a-z0-9-]+)/g)].map((match) => match[1]));
const referenced = new Set([...js.matchAll(/(?<![-\w])(dsc-[a-z0-9-]+)/g)].map((match) => match[1]));
const prefixes = [...js.matchAll(/(dsc-[a-z0-9-]*-)' \+/g)].map((match) => match[1]);
const dataAttrs = new Set([...js.matchAll(/data-(dsc-[a-z0-9-]+)/g)].map((match) => 'dsc-' + match[1].slice(4)));
const knownNonClasses = new Set(['dsc-x', 'dsc-status']);
for (const name of referenced) {
  if (defined.has(name) || prefixes.some((prefix) => name.startsWith(prefix))) continue;
  if (dataAttrs.has(name) || name.startsWith('dsc-anchor') || knownNonClasses.has(name)) continue;
  notes.push(`class referenced in JS without a CSS rule (hook-only marker?): ${name}`);
}
for (const name of defined) {
  if (keyframes.has(name) || referenced.has(name) || prefixes.some((prefix) => name.startsWith(prefix))) continue;
  problems.push(`CSS class never referenced in JS: ${name}`);
}

// ---- 2. Workflows 字典、CSS 与无硬编码颜色检查 ----
let wfZh = new Set();
let wfEn = new Set();
let wfDefined = new Set();
if (!wfSource) {
  problems.push('missing WORKFLOWS MODULE delimiters in client.js');
} else {
  wfZh = dictIn(wfSource, 'const WF_DICTS = {', 'zh');
  wfEn = dictIn(wfSource, 'const WF_DICTS = {', 'en');
  for (const key of wfZh) if (!wfEn.has(key)) problems.push(`WF_DICTS key only in zh: ${key}`);
  for (const key of wfEn) if (!wfZh.has(key)) problems.push(`WF_DICTS key only in en: ${key}`);

  const wfDictStart = wfSource.indexOf('const WF_DICTS = {');
  const wfCssStart = wfSource.indexOf('const WF_CSS = [');
  const wfCssEnd = wfSource.indexOf("].join('');", wfCssStart);
  const wfJs = wfSource.slice(0, wfDictStart) + wfSource.slice(wfCssEnd) + '\n' + js;
  const wfCss = wfSource.slice(wfCssStart, wfCssEnd);

  const wfLiterals = new Set([...wfJs.matchAll(/'([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9-]+)*)'/g)].map((match) => match[1]));
  const wfLiteralPrefixes = new Set([...wfJs.matchAll(/'([a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9-]+)*\.)'\s*\+/g)].map((match) => match[1]));
  for (const key of wfZh) {
    if (wfLiterals.has(key)) continue;
    const prefix = key.slice(0, key.lastIndexOf('.') + 1);
    if (prefix && (wfLiterals.has(prefix) || wfLiteralPrefixes.has(prefix))) continue;
    problems.push(`WF_DICTS key never referenced: ${key}`);
  }
  for (const match of wfJs.matchAll(/\bwt\('([^']+)'/g)) {
    if (match[1].endsWith('.')) continue;
    if (!wfZh.has(match[1])) problems.push(`wt() references a missing key: ${match[1]}`);
  }

  // Extract CSS text literals only (avoid counting JS comment lines if any).
  wfDefined = new Set([...wfCss.matchAll(/(?<![-\w])(dwf-[a-z0-9-]+)/g)].map((match) => match[1]));
  const wfKeyframes = new Set([...wfCss.matchAll(/@keyframes\s+(dwf-[a-z0-9-]+)/g)].map((match) => match[1]));
  const wfReferenced = new Set([...wfJs.matchAll(/(?<![-\w])(dwf-[a-z0-9-]+)/g)].map((match) => match[1]));
  const wfPrefixes = [...wfJs.matchAll(/(dwf-[a-z0-9-]*-)' \+/g)].map((match) => match[1]);
  const wfDataAttrs = new Set([...wfCss.matchAll(/data-(dwf-[a-z0-9-]+)/g)].map((match) => 'dwf-' + match[1].slice(4)));
  const wfIds = new Set([
    ...wfJs.matchAll(/(?:id|htmlFor|aria-describedby|aria-controls|aria-labelledby):\s*'(dwf-[a-z0-9-]+)'/g),
  ].map((match) => match[1]));
  const wfAnchorRefs = new Set(['dwf-run-form', 'dwf-create-form', 'dwf-revise-form', 'dwf-meta-form']);

  for (const name of wfReferenced) {
    if (wfDefined.has(name) || wfPrefixes.some((prefix) => name.startsWith(prefix))) continue;
    if (wfDataAttrs.has(name) || wfIds.has(name) || wfAnchorRefs.has(name)) continue;
    notes.push(`dwf class referenced in JS without a CSS rule: ${name}`);
  }
  for (const name of wfDefined) {
    if (wfKeyframes.has(name) || wfReferenced.has(name) || wfPrefixes.some((prefix) => name.startsWith(prefix))) continue;
    if (wfDataAttrs.has(name)) continue;
    problems.push(`WF_CSS class never referenced in JS: ${name}`);
  }

  // Zero hardcoded colors inside WF_CSS.
  for (const hex of wfCss.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
    problems.push(`WF_CSS hardcoded hex color forbidden: ${hex[0]}`);
  }
  for (const fn of wfCss.matchAll(/\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\s*\(/gi)) {
    problems.push(`WF_CSS hardcoded color function forbidden: ${fn[0]}`);
  }
}

for (const note of notes) console.log('note  ' + note);
// ---- 3. src/client 拼接一致性 & 文档版本一致性 ----
if (!process.env.ZUI_CLIENT) {
  const rootDir = path.join(__dirname, '..');
  const srcDir = path.join(rootDir, 'src', 'client');
  if (fs.existsSync(srcDir)) {
    const parts = fs.readdirSync(srcDir).filter((name) => name.endsWith('.js')).sort();
    const built = Buffer.concat(parts.map((name) => fs.readFileSync(path.join(srcDir, name))));
    const actual = fs.readFileSync(path.join(rootDir, 'client.js'));
    if (!actual.equals(built)) {
      problems.push('client.js is out of sync with src/client/*.js (run: npm run build:client)');
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const ver = pkg.version;
  const readmeZh = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  const readmeEn = fs.readFileSync(path.join(rootDir, 'README.en.md'), 'utf8');
  const notice = fs.readFileSync(path.join(rootDir, 'NOTICE.md'), 'utf8');
  if (!readmeZh.includes(`version-${ver}-`) || !readmeZh.includes(`dsh-visor v${ver}`)) {
    problems.push(`README.md version does not match package.json (${ver})`);
  }
  if (!readmeEn.includes(`version-${ver}-`) || !readmeEn.includes(`dsh-visor v${ver}`)) {
    problems.push(`README.en.md version does not match package.json (${ver})`);
  }
  if (!notice.includes(`dsh-visor\` v${ver}`)) {
    problems.push(`NOTICE.md version does not match package.json (${ver})`);
  }
}

for (const problem of problems) console.log('FAIL  ' + problem);
console.log(`\nzh=${zh.size} en=${en.size} cssClasses=${defined.size} wfZh=${wfZh.size} wfEn=${wfEn.size} wfCssClasses=${wfDefined.size} problems=${problems.length} notes=${notes.length}`);
process.exit(problems.length === 0 ? 0 : 1);
