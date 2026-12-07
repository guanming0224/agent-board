// 發布檔簽章的共用函式（CONTRACTS §21.13、docs/release-signing.md）：只用 node 內建的 crypto，不加相依。
// hub 端的驗簽在 packages/hub/src/releaseSigning.ts（同一個格式）。
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLIC_KEYS_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'release-signing',
  'public-keys.json',
);

/** 公鑰清單 `{ keys: [{ id, publicKey }] }`；publicKey 是 Ed25519 SPKI DER 的 base64。 */
export function readPublicKeys(file = PUBLIC_KEYS_FILE) {
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || !Array.isArray(parsed.keys)) throw new Error(`${file}: keys 必須是陣列`);
  return parsed.keys.map(({ id, publicKey }) => {
    if (typeof id !== 'string' || !id || typeof publicKey !== 'string' || !publicKey) {
      throw new Error(`${file}: 每把公鑰都要有 id 與 publicKey`);
    }
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error(`${file}: ${id} 不是 Ed25519`);
    return { id, publicKey, key };
  });
}

/** 私鑰（PKCS#8 PEM）→ Ed25519 KeyObject；不是 Ed25519 丟錯。錯誤訊息不帶私鑰內容。 */
export function loadPrivateKey(pem) {
  let key;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new Error('私鑰讀不懂（需要 PKCS#8 PEM 格式的 Ed25519 私鑰）');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('私鑰不是 Ed25519');
  return key;
}

/** 公鑰清單裡的一筆（SPKI DER base64）。 */
export function publicKeyEntry(privateOrPublicKey, id) {
  const key =
    privateOrPublicKey.type === 'public' ? privateOrPublicKey : createPublicKey(privateOrPublicKey);
  const publicKey = key.export({ format: 'der', type: 'spki' }).toString('base64');
  return { id, publicKey };
}

/** 簽 SHA256SUMS 的位元組，回傳 .sig 檔內容（base64 一行）。 */
export function signSums(bytes, privateKey) {
  return `${sign(null, bytes, privateKey).toString('base64')}\n`;
}

/** 用任一把公鑰驗；回傳驗過的 id 或 null。 */
export function verifySums(bytes, signatureText, keys) {
  const text = String(signatureText).trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const signature = Buffer.from(text, 'base64');
  if (signature.length !== 64) return null;
  for (const { id, key } of keys) {
    try {
      if (verify(null, bytes, key, signature)) return id;
    } catch {
      // 試下一把
    }
  }
  return null;
}
