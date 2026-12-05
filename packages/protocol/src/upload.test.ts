import { describe, expect, it } from 'vitest';
import {
  HubToDaemon,
  numberedUploadName,
  sanitizeUploadName,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_NAME_MAX,
  uploadPasteText,
} from './index';

describe('sanitizeUploadName', () => {
  it.each([
    ['report.pdf', 'report.pdf'],
    ['財報 2026 Q3.xlsx', '財報 2026 Q3.xlsx'],
    ['../../etc/passwd', 'passwd'],
    ['C:\\Users\\me\\Desktop\\a.png', 'a.png'],
    ['.env', 'env'],
    ['..', 'file'],
    ['', 'file'],
    ['   ', 'file'],
    ['it\'s "quoted" $HOME `x`.txt', 'it_s _quoted_ _HOME _x_.txt'],
    ['a<b>c:d|e?f*g.txt', 'a_b_c_d_e_f_g.txt'],
    ['tab\there\nnewline.txt', 'tab_here_newline.txt'],
    ['trailing dot. . .', 'trailing dot'],
    ['CON.txt', '_CON.txt'],
    ['lpt1', '_lpt1'],
    ['con.tar.gz', '_con.tar.gz'],
    ['COM¹.txt', '_COM¹.txt'],
    ['console.log', 'console.log'],
  ])('%j → %j', (raw, expected) => {
    expect(sanitizeUploadName(raw)).toBe(expected);
  });

  it('太長：保留副檔名，主檔名截到字數上限', () => {
    const name = sanitizeUploadName(`${'a'.repeat(500)}.pdf`);
    expect(name).toBe(`${'a'.repeat(UPLOAD_NAME_MAX)}.pdf`);
  });

  it('中文長檔名：照 UTF-8 位元組截（ext4 檔名上限 255 bytes，留空間給 -999）', () => {
    const name = sanitizeUploadName(`${'長'.repeat(500)}.pdf`);
    expect(name.endsWith('.pdf')).toBe(true);
    const bytes = new TextEncoder().encode(name).length;
    expect(bytes).toBeLessThanOrEqual(240);
    expect(bytes).toBeGreaterThan(230);
  });

  it('看起來像副檔名但太長：整個當主檔名', () => {
    expect(sanitizeUploadName(`a.${'x'.repeat(40)}`)).toBe(`a.${'x'.repeat(40)}`);
  });
});

describe('numberedUploadName', () => {
  it('加在副檔名前面', () => {
    expect(numberedUploadName('報告.pdf', 2)).toBe('報告-2.pdf');
    expect(numberedUploadName('README', 3)).toBe('README-3');
  });
});

describe('uploadPasteText', () => {
  it('安全字元原樣、其他加單引號，最後多一個空白', () => {
    expect(uploadPasteText(['/a/b.png'])).toBe('/a/b.png ');
    expect(uploadPasteText(['/a/my file.png', '/b/c.pdf'])).toBe("'/a/my file.png' /b/c.pdf ");
    expect(uploadPasteText(["/o'neil/x.png"])).toBe("'/o'\\''neil/x.png' ");
    expect(uploadPasteText(['C:\\Users\\me\\x.png'])).toBe('C:\\Users\\me\\x.png ');
    expect(uploadPasteText([])).toBe('');
  });
});

describe('upload.write schema', () => {
  it('一整塊 base64 收得下；uploadId 只能是英數與 -', () => {
    const data = Buffer.alloc(UPLOAD_CHUNK_BYTES).toString('base64');
    const message = {
      type: 'upload.write',
      requestId: 'r',
      sessionId: 's',
      uploadId: 'abcd-1234',
      name: 'x',
      offset: 0,
      data,
      last: true,
    };
    expect(HubToDaemon.safeParse(message).success).toBe(true);
    expect(HubToDaemon.safeParse({ ...message, uploadId: '../x' }).success).toBe(false);
    expect(HubToDaemon.safeParse({ ...message, data: `${data}AAAAAAAA` }).success).toBe(false);
  });
});
