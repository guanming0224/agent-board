#!/usr/bin/env node
// 產生發布檔簽章用的 Ed25519 金鑰對（CONTRACTS §21.13、docs/release-signing.md）。
//
//   node scripts/release-signing-keygen.mjs --out <私鑰檔路徑> [--id <公鑰 id>] [--add]
//
// - 私鑰（PKCS#8 PEM）寫到 --out，權限 600；檔案已存在、或路徑在這個 repo 裡面（避免不小心 commit）就拒絕。
//   私鑰內容不會印到螢幕。之後把這個檔的內容貼到 GitHub repo 的 Actions secret AGENT_BOARD_RELEASE_SIGNING_KEY。
// - 公鑰印出來（JSON 一筆）；帶 --add 直接加進 release-signing/public-keys.json（再 commit）。
// 只用 node 內建模組，不連網、不開子程序。
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLIC_KEYS_FILE, publicKeyEntry, readPublicKeys } from './lib/release-signing.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function usage(message) {
  if (message) console.error(message);
  console.error(
    '用法：node scripts/release-signing-keygen.mjs --out <私鑰檔路徑（repo 外）> [--id <公鑰 id>] [--add]',
  );
  process.exit(2);
}

export function parseArgs(argv) {
  const args = { out: null, id: null, add: false, keysFile: PUBLIC_KEYS_FILE };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out') args.out = argv[++i] ?? null;
    else if (arg === '--id') args.id = argv[++i] ?? null;
    else if (arg === '--add') args.add = true;
    // 測試用：寫到別的公鑰檔。
    else if (arg === '--keys-file') args.keysFile = argv[++i] ?? null;
    else usage(`不認得的參數：${arg}`);
  }
  return args;
}

/** 路徑在 repo 裡面（含 repo 本身）→ true。 */
export function insideRepo(path, root = REPO_ROOT) {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.out) usage('缺 --out：私鑰要寫到哪裡（放 repo 外面，例如家目錄底下的私人資料夾）');
  const out = resolve(args.out);
  if (insideRepo(out)) usage('私鑰路徑在 repo 裡面，拒絕（避免被 commit）；請放到 repo 外');
  const id = args.id ?? `release-${new Date().toISOString().slice(0, 10)}`;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) usage('--id 只能用英數字與 . _ -（最多 64 字）');

  const keys = readPublicKeys(args.keysFile);
  if (args.add && keys.some((k) => k.id === id)) usage(`公鑰檔裡已經有 id ${id}`);

  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
  try {
    // wx：檔案已存在就失敗，不覆蓋舊私鑰。
    writeFileSync(out, pem, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    console.error(`寫不了私鑰檔 ${out}：${error.code ?? error.message}`);
    process.exit(1);
  }
  if (process.platform !== 'win32') chmodSync(out, 0o600);

  const entry = publicKeyEntry(publicKey, id);
  console.log(`私鑰已寫到 ${out}（權限 600）。不要 commit、不要傳給別人。`);
  console.log('公鑰（release-signing/public-keys.json 的 keys 裡的一筆）：');
  console.log(JSON.stringify(entry, null, 2));
  if (args.add) {
    const file = JSON.parse(readFileSync(args.keysFile, 'utf8'));
    file.keys.push(entry);
    writeFileSync(args.keysFile, `${JSON.stringify(file, null, 2)}\n`);
    readPublicKeys(args.keysFile); // 寫回後再讀一次確認格式
    console.log(`已加進 ${args.keysFile}；記得 commit。`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
