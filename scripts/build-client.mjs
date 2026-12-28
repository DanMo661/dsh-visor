#!/usr/bin/env node
/**
 * Zero-dependency bundler for DSH Visor's browser bundle (`client.js`).
 * Concatenates `src/client/*.js` in sorted filename order into `client.js`.
 * Usage:
 *   node scripts/build-client.mjs          # write client.js
 *   node scripts/build-client.mjs --check  # exit 1 if client.js is out of sync
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src', 'client');
const OUT_FILE = path.join(ROOT, 'client.js');

const parts = fs.readdirSync(SRC_DIR)
  .filter((name) => name.endsWith('.js'))
  .sort();

if (parts.length === 0) {
  console.error('build-client: no .js files found in src/client');
  process.exit(1);
}

const chunks = parts.map((name) => fs.readFileSync(path.join(SRC_DIR, name)));
const built = Buffer.concat(chunks);

if (process.argv.includes('--check')) {
  const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE) : Buffer.alloc(0);
  if (!current.equals(built)) {
    console.error('build-client: client.js is out of sync with src/client/*.js (run: node scripts/build-client.mjs)');
    process.exit(1);
  }
  console.log(`build-client: ok (${parts.length} parts, ${built.length} bytes)`);
  process.exit(0);
}

fs.writeFileSync(OUT_FILE, built);
console.log(`build-client: wrote client.js (${parts.length} parts, ${built.length} bytes)`);
