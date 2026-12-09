/*
 * 一键初始化 Cloudflare D1：
 *  1. 创建（或复用）dev / prod 两个数据库
 *  2. 把 database_id 回填到 wrangler.jsonc
 *  3. 对两个库应用 migrations
 *
 * 前置：先运行 `npx wrangler login`。
 * 本脚本不会输出任何 secret。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const configPath = 'wrangler.jsonc';
const dbNames = { prod: 'tennis-court-h5-prod', dev: 'tennis-court-h5-dev' };

/* 直接调用本地安装的 wrangler 入口，避免 Windows 上 npx.cmd 的 shell 兼容问题 */
const wranglerPkgPath = require.resolve('wrangler/package.json');
const wranglerPkg = JSON.parse(fs.readFileSync(wranglerPkgPath, 'utf8'));
const bin =
  typeof wranglerPkg.bin === 'string'
    ? wranglerPkg.bin
    : wranglerPkg.bin.wrangler || Object.values(wranglerPkg.bin)[0];
const wranglerEntry = path.resolve(path.dirname(wranglerPkgPath), bin);

function runWrangler(args, { inherit = false } = {}) {
  return execFileSync(process.execPath, [wranglerEntry, ...args], {
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

function assertLoggedIn() {
  let output = '';
  try {
    output = runWrangler(['whoami']);
  } catch {
    /* 未登录时 wrangler 可能返回非零 */
  }
  if (/not authenticated/i.test(output) || !/account/i.test(output)) {
    console.error('尚未登录 Cloudflare。请先运行：npx wrangler login');
    process.exit(1);
  }
}

function findExistingDatabase(name) {
  try {
    const parsed = JSON.parse(runWrangler(['d1', 'list', '--json']));
    const list = Array.isArray(parsed) ? parsed : parsed.d1_databases || [];
    const hit = list.find((db) => db.name === name || db.database_name === name);
    return hit?.uuid || hit?.database_id || hit?.id || null;
  } catch {
    return null;
  }
}

function ensureDatabase(name) {
  const existing = findExistingDatabase(name);
  if (existing) {
    console.log(`- ${name} 已存在：${existing}`);
    return existing;
  }

  const output = runWrangler(['d1', 'create', name, '--location', 'apac']);
  const match = output.match(/"database_id"\s*:\s*"([^"]+)"/);
  if (!match) throw new Error(`创建 ${name} 后未解析到 database_id，请手动检查：\n${output}`);
  console.log(`- 已创建 ${name}：${match[1]}`);
  return match[1];
}

/* 按 database_name 定位同一块里的 database_id，重复运行也安全 */
function writeDatabaseId(text, dbName, id) {
  const pattern = new RegExp(
    `("database_name"\\s*:\\s*"${dbName}"[\\s\\S]*?"database_id"\\s*:\\s*")[^"]+(")`
  );
  const next = text.replace(pattern, `$1${id}$2`);
  if (next === text) throw new Error(`未能在 wrangler.jsonc 中找到 ${dbName} 的 database_id 字段`);
  return next;
}

assertLoggedIn();
console.log('检查 / 创建 D1 数据库…');

const ids = {
  prod: ensureDatabase(dbNames.prod),
  dev: ensureDatabase(dbNames.dev),
};

let config = fs.readFileSync(configPath, 'utf8');
config = writeDatabaseId(config, dbNames.prod, ids.prod);
config = writeDatabaseId(config, dbNames.dev, ids.dev);
fs.writeFileSync(configPath, config, 'utf8');
console.log('已将 database_id 写入 wrangler.jsonc');

console.log('\n应用远程迁移…');
/* 顶层是 prod，dev 需要显式 --env dev */
runWrangler(
  ['d1', 'migrations', 'apply', dbNames.dev, '--remote', '--env', 'dev', '-y'],
  { inherit: true }
);
runWrangler(['d1', 'migrations', 'apply', dbNames.prod, '--remote', '-y'], {
  inherit: true,
});

console.log('\nD1 初始化完成。接下来：');
console.log('  npx wrangler secret put SENDKEY_ENC_KEY                    # prod（默认环境，上线用）');
console.log('  npx wrangler secret put SENDKEY_ENC_KEY --env dev          # dev（本地/测试）');
console.log('  npm run deploy                                              # 上线（默认 prod）');
console.log('  npm run d1:local                                            # 本地 dev 库建表');
console.log('  本地调试直接用 npm run dev，走 dev 库，不会动生产数据。');
