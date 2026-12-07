#!/usr/bin/env node
// Release workflow 的 publish 步驟：簽合併後的 SHA256SUMS → SHA256SUMS.sig（CONTRACTS §21.13）。
//
//   AGENT_BOARD_RELEASE_SIGNING_KEY=<PKCS#8 PEM> node scripts/release-sign.mjs <SHA256SUMS 路徑>
//
// - 私鑰只從環境變數讀（GitHub Actions secret），不寫檔、不印出來。
// - 沒有私鑰：release-signing/public-keys.json 還是空的 → 印警告、不產 .sig、照常成功（還沒啟用簽章）；
//   公鑰檔已經有公鑰 → 失敗（新 hub 會拒絕沒簽的版本，不能發出去）。
// - 有私鑰：簽完用公鑰檔驗一次；公鑰檔有公鑰而這把私鑰對不上任何一把 → 失敗（避免發出 hub 不收的版本）。
// 只用 node 內建模組，不連網、不開子程序。
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadPrivateKey,
  PUBLIC_KEYS_FILE,
  publicKeyEntry,
  readPublicKeys,
  signSums,
  verifySums,
} from './lib/release-signing.mjs';

export const SIGNING_KEY_ENV = 'AGENT_BOARD_RELEASE_SIGNING_KEY';

/** 回傳 { code, sigPath }；訊息寫到 log（預設 console）。 */
export function run({ sumsPath, pem, keysFile = PUBLIC_KEYS_FILE, log = console }) {
  const keys = readPublicKeys(keysFile);
  if (!pem || !pem.trim()) {
    if (keys.length > 0) {
      log.error(
        `::error::release-signing/public-keys.json 已有公鑰，但沒有 ${SIGNING_KEY_ENV}：hub 會拒絕沒簽章的版本，不發布。`,
      );
      return { code: 1, sigPath: null };
    }
    log.warn(
      `::warning::沒有 ${SIGNING_KEY_ENV}，這版不產 SHA256SUMS.sig（公鑰檔還是空的，hub 只驗 SHA-256）。`,
    );
    return { code: 0, sigPath: null };
  }
  let privateKey;
  try {
    privateKey = loadPrivateKey(pem);
  } catch (error) {
    log.error(`::error::${SIGNING_KEY_ENV}：${error.message}`);
    return { code: 1, sigPath: null };
  }
  const bytes = readFileSync(sumsPath);
  const signature = signSums(bytes, privateKey);
  const own = publicKeyEntry(privateKey, 'this-key');
  if (keys.length > 0) {
    const id = verifySums(bytes, signature, keys);
    if (!id) {
      log.error(
        `::error::${SIGNING_KEY_ENV} 對不上 release-signing/public-keys.json 的任何一把公鑰（這把的公鑰：${own.publicKey}），不發布。`,
      );
      return { code: 1, sigPath: null };
    }
    log.log(`SHA256SUMS 已簽章（公鑰 id ${id}）。`);
  } else {
    log.warn(
      `::warning::已產生 SHA256SUMS.sig，但公鑰檔還是空的，hub 還不會檢查。這把私鑰的公鑰：${own.publicKey}`,
    );
  }
  const sigPath = `${sumsPath}.sig`;
  writeFileSync(sigPath, signature);
  return { code: 0, sigPath };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sumsPath = process.argv[2];
  if (!sumsPath) {
    console.error('用法：node scripts/release-sign.mjs <SHA256SUMS 路徑>');
    process.exit(2);
  }
  const { code } = run({ sumsPath, pem: process.env[SIGNING_KEY_ENV] });
  process.exit(code);
}
