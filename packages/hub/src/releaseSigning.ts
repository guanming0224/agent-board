// 發布檔簽章（CONTRACTS §21.13、docs/release-signing.md）：
// Release workflow 用 Ed25519 私鑰（GitHub Actions secret）簽合併後的 SHA256SUMS，產生 SHA256SUMS.sig（base64 一行）。
// 公鑰釘在 repo 的 release-signing/public-keys.json，打包進 hub；不從環境變數、設定、資料庫讀，免得被改掉繞過。
// 清單空＝還沒啟用（只驗 SHA-256，和以前一樣）；有任何一把＝新版一定要有 .sig 而且用其中一把驗過。
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import pinnedKeysFile from '../../../release-signing/public-keys.json' with { type: 'json' };

export const SIGNATURE_ASSET = 'SHA256SUMS.sig';

export interface ReleaseSigningKey {
  id: string;
  key: KeyObject;
}

const KeysFile = z.object({
  keys: z.array(
    z.object({
      id: z.string().min(1),
      /** Ed25519 公鑰，SPKI DER 的 base64。 */
      publicKey: z.string().min(1),
    }),
  ),
});

/** 讀公鑰清單；格式錯、不是 Ed25519 就丟錯（不默默當成空清單，否則等於關掉驗簽）。 */
export function parseSigningKeys(value: unknown): ReleaseSigningKey[] {
  const parsed = KeysFile.parse(value);
  return parsed.keys.map(({ id, publicKey }) => {
    const key = createPublicKey({
      key: Buffer.from(publicKey, 'base64'),
      format: 'der',
      type: 'spki',
    });
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new Error(`release signing key ${id} is not Ed25519`);
    }
    return { id, key };
  });
}

/** 隨 hub 發布的公鑰（release-signing/public-keys.json）。 */
export const PINNED_RELEASE_KEYS: readonly ReleaseSigningKey[] = parseSigningKeys(pinnedKeysFile);

/**
 * 用任一把公鑰驗 SHA256SUMS 的簽章。`signature` 是 .sig 檔的內容（base64，前後空白忽略）。
 * 回傳驗過的那把的 id；格式錯或都驗不過回 null。
 */
export function verifySumsSignature(
  sums: Buffer,
  signature: string,
  keys: readonly ReleaseSigningKey[],
): string | null {
  const text = signature.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length !== 64) return null;
  for (const { id, key } of keys) {
    try {
      if (verify(null, sums, key, bytes)) return id;
    } catch {
      // 這把不行，試下一把
    }
  }
  return null;
}
