// 發布檔簽章的腳本（CONTRACTS §21.13）：產生金鑰、workflow 的簽章步驟。金鑰都是測試裡臨時產生的。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { insideRepo } from './release-signing-keygen.mjs';
import { readPublicKeys, verifySums, PUBLIC_KEYS_FILE } from './lib/release-signing.mjs';
import { run } from './release-sign.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const keygen = join(here, 'release-signing-keygen.mjs');
const tmp = mkdtempSync(join(tmpdir(), 'ab-release-signing-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const quiet = { log() {}, warn() {}, error() {} };
const recorder = () => {
  const lines = [];
  const push = (...args) => lines.push(args.join(' '));
  return { lines, log: { log: push, warn: push, error: push } };
};

function emptyKeysFile(name) {
  const file = join(tmp, name);
  writeFileSync(file, `${JSON.stringify({ comment: 'test', keys: [] }, null, 2)}\n`);
  return file;
}

function sumsFile(name, content = `${'a'.repeat(64)}  agent-board-0.2.0-darwin-arm64.tar.gz\n`) {
  const file = join(tmp, name);
  writeFileSync(file, content);
  return file;
}

describe('release-signing-keygen', () => {
  it('repo 裡的公鑰檔讀得起來', () => {
    assert.ok(Array.isArray(readPublicKeys(PUBLIC_KEYS_FILE)));
  });

  it('私鑰寫到指定路徑（600），公鑰用 --add 加進公鑰檔；不覆蓋已存在的私鑰', () => {
    const keysFile = emptyKeysFile('keys-add.json');
    const out = join(tmp, 'signing.pem');
    const stdout = execFileSync(
      process.execPath,
      [keygen, '--out', out, '--id', 'test-1', '--add', '--keys-file', keysFile],
      { encoding: 'utf8' },
    );
    const pem = readFileSync(out, 'utf8');
    assert.match(pem, /BEGIN PRIVATE KEY/);
    assert.ok(!stdout.includes('PRIVATE KEY'), '私鑰不能印出來');
    if (process.platform !== 'win32') assert.equal(statSync(out).mode & 0o777, 0o600);
    const keys = readPublicKeys(keysFile);
    assert.deepEqual(
      keys.map((k) => k.id),
      ['test-1'],
    );
    assert.ok(stdout.includes(keys[0].publicKey));

    const again = spawnSync(process.execPath, [keygen, '--out', out, '--keys-file', keysFile], {
      encoding: 'utf8',
    });
    assert.notEqual(again.status, 0);
    assert.equal(readFileSync(out, 'utf8'), pem, '舊私鑰不能被覆蓋');
  });

  it('私鑰路徑在 repo 裡：拒絕', () => {
    const repo = join(here, '..');
    assert.equal(insideRepo(join(repo, 'signing.pem')), true);
    assert.equal(insideRepo(repo), true);
    assert.equal(insideRepo(join(tmp, 'x.pem')), false);
    const result = spawnSync(
      process.execPath,
      [keygen, '--out', join(repo, 'should-not-exist.pem')],
      {
        encoding: 'utf8',
      },
    );
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(join(repo, 'should-not-exist.pem')), false);
  });
});

describe('release-sign（workflow 的簽章步驟）', () => {
  const makeKey = (id, keysFile) => {
    const out = join(tmp, `${id}.pem`);
    execFileSync(process.execPath, [
      keygen,
      '--out',
      out,
      '--id',
      id,
      '--add',
      '--keys-file',
      keysFile,
    ]);
    return readFileSync(out, 'utf8');
  };

  it('沒有 secret、公鑰檔是空的：警告、不產 .sig、成功', () => {
    const sums = sumsFile('SUMS-none');
    const rec = recorder();
    const result = run({
      sumsPath: sums,
      pem: '',
      keysFile: emptyKeysFile('k0.json'),
      log: rec.log,
    });
    assert.equal(result.code, 0);
    assert.equal(existsSync(`${sums}.sig`), false);
    assert.ok(rec.lines.some((l) => l.startsWith('::warning::')));
  });

  it('沒有 secret、但公鑰檔有公鑰：失敗（不能發出 hub 不收的版本）', () => {
    const keysFile = emptyKeysFile('k1.json');
    makeKey('pinned-1', keysFile);
    const result = run({
      sumsPath: sumsFile('SUMS-missing'),
      pem: undefined,
      keysFile,
      log: quiet,
    });
    assert.equal(result.code, 1);
  });

  it('有 secret 而且對得上公鑰：產生 .sig，用公鑰驗得過；SHA256SUMS 改一個字就驗不過', () => {
    const keysFile = emptyKeysFile('k2.json');
    const pem = makeKey('pinned-2', keysFile);
    const sums = sumsFile('SUMS-ok');
    const result = run({ sumsPath: sums, pem, keysFile, log: quiet });
    assert.equal(result.code, 0);
    const sig = readFileSync(result.sigPath, 'utf8');
    const keys = readPublicKeys(keysFile);
    assert.equal(verifySums(readFileSync(sums), sig, keys), 'pinned-2');
    const tampered = Buffer.from(readFileSync(sums, 'utf8').replace('a', 'b'));
    assert.equal(verifySums(tampered, sig, keys), null);
  });

  it('secret 對不上公鑰檔、不是 Ed25519、讀不懂：失敗，錯誤訊息不帶私鑰', () => {
    const keysFile = emptyKeysFile('k3.json');
    makeKey('pinned-3', keysFile);
    const stray = generateKeyPairSync('ed25519').privateKey.export({
      format: 'pem',
      type: 'pkcs8',
    });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      format: 'pem',
      type: 'pkcs8',
    });
    for (const pem of [stray, ec, 'not a key']) {
      const sums = sumsFile('SUMS-bad');
      const rec = recorder();
      const result = run({ sumsPath: sums, pem, keysFile, log: rec.log });
      assert.equal(result.code, 1);
      assert.equal(existsSync(`${sums}.sig`), false);
      assert.ok(!rec.lines.join('\n').includes('PRIVATE KEY'));
    }
  });

  it('有 secret、公鑰檔還是空的：照樣產 .sig，警告裡印出公鑰（方便核對）', () => {
    const pem = generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });
    const rec = recorder();
    const result = run({
      sumsPath: sumsFile('SUMS-early'),
      pem,
      keysFile: emptyKeysFile('k4.json'),
      log: rec.log,
    });
    assert.equal(result.code, 0);
    assert.ok(existsSync(result.sigPath));
    assert.ok(rec.lines.some((l) => l.startsWith('::warning::') && l.includes('MCowBQYDK2VwAyEA')));
  });
});
