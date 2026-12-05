// 傳檔案（CONTRACTS §29）：剪貼簿判斷、上傳後貼上、對話框跳出時先不貼。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approval, Session } from '@agent-board/protocol';

const board = vi.hoisted(() => ({
  state: { sessions: [] as Pick<Session, 'id' | 'status'>[], approvals: [] as Approval[] },
}));
vi.mock('./store', () => ({ useBoard: { getState: () => board.state } }));

await import('../canvas/messages');
const { pastedFiles, pastePending, uploadAndPaste, useUploadNotes } = await import('./upload');

/** 只有測試用得到的那幾個欄位（node 沒有 DataTransfer）。 */
function clipboard(files: File[], text = ''): DataTransfer {
  return {
    files: files as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    types: files.length > 0 ? ['Files'] : [],
    getData: (type: string) => (type === 'text/plain' ? text : ''),
  } as unknown as DataTransfer;
}

const file = (name: string, size = 3) => new File([new Uint8Array(size)], name);

describe('pastedFiles', () => {
  it('截圖（沒有文字）：當成檔案', () => {
    const shot = file('image.png');
    expect(pastedFiles(clipboard([shot]))).toEqual([shot]);
  });

  it('從 Excel／網頁複製（有文字又附一張預覽圖）：照常當文字貼', () => {
    expect(pastedFiles(clipboard([file('image.png')], 'A\tB\n1\t2'))).toEqual([]);
  });

  it('從 Finder 複製檔案（文字就是檔名）：當成檔案', () => {
    const a = file('a.pdf');
    const b = file('b.csv');
    expect(pastedFiles(clipboard([a, b], 'a.pdf\nb.csv'))).toEqual([a, b]);
  });

  it('沒有檔案、沒有剪貼簿：空的', () => {
    expect(pastedFiles(clipboard([], 'hello'))).toEqual([]);
    expect(pastedFiles(null)).toEqual([]);
  });
});

describe('uploadAndPaste', () => {
  const SESSION = 's1';
  const backend = {
    uploadFile: vi.fn(async (sessionId: string, f: File) => ({
      path: `/up/${sessionId}/${f.name}`,
      name: f.name,
      size: f.size,
    })),
  };

  beforeEach(() => {
    board.state = { sessions: [{ id: SESSION, status: 'running' }], approvals: [] };
    useUploadNotes.setState({ notes: {} });
    backend.uploadFile.mockClear();
  });

  it('全部傳完一次貼上（有空白的加引號）；失敗的不貼、訊息寫原因', async () => {
    backend.uploadFile.mockImplementationOnce(async () => {
      throw new Error('disk full');
    });
    const paste = vi.fn();
    const paths = await uploadAndPaste(
      backend,
      SESSION,
      [file('bad.txt'), file('my notes.txt')],
      paste,
    );
    expect(paths).toEqual(['/up/s1/my notes.txt']);
    expect(paste).toHaveBeenCalledWith("'/up/s1/my notes.txt' ");
    const note = useUploadNotes.getState().notes[SESSION];
    expect(note).toMatchObject({ failed: true, busy: false });
    expect(note?.text).toContain('disk full');
  });

  it('超過大小上限的不傳', async () => {
    const paste = vi.fn();
    await uploadAndPaste(backend, SESSION, [file('big.bin', 50 * 1024 * 1024 + 1)], paste);
    expect(backend.uploadFile).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(useUploadNotes.getState().notes[SESSION]?.failed).toBe(true);
  });

  it('傳的時候跳出對話框：先不貼，留著等使用者按「貼上路徑」；對話框還在就不貼', async () => {
    backend.uploadFile.mockImplementationOnce(async (sessionId, f) => {
      board.state = { ...board.state, sessions: [{ id: SESSION, status: 'waiting_permission' }] };
      return { path: `/up/${sessionId}/${f.name}`, name: f.name, size: f.size };
    });
    const paste = vi.fn();
    await uploadAndPaste(backend, SESSION, [file('a.png')], paste);
    expect(paste).not.toHaveBeenCalled();
    expect(useUploadNotes.getState().notes[SESSION]?.pending).toBe('/up/s1/a.png ');

    expect(pastePending(SESSION, paste)).toBe(false);
    expect(paste).not.toHaveBeenCalled();

    board.state = { ...board.state, sessions: [{ id: SESSION, status: 'running' }] };
    expect(pastePending(SESSION, paste)).toBe(true);
    expect(paste).toHaveBeenCalledWith('/up/s1/a.png ');
    expect(useUploadNotes.getState().notes[SESSION]).toBeUndefined();
  });

  it('同一個 session 上一批還在傳：新的不接，並說明', async () => {
    let release: () => void = () => {};
    backend.uploadFile.mockImplementationOnce(
      (sessionId, f) =>
        new Promise((resolve) => {
          release = () =>
            resolve({ path: `/up/${sessionId}/${f.name}`, name: f.name, size: f.size });
        }),
    );
    const paste = vi.fn();
    const first = uploadAndPaste(backend, SESSION, [file('a.png')], paste);
    expect(await uploadAndPaste(backend, SESSION, [file('b.png')], paste)).toEqual([]);
    expect(useUploadNotes.getState().notes[SESSION]?.text).toMatch(/still|還在傳/);
    release();
    await first;
    expect(paste).toHaveBeenCalledTimes(1);
  });
});
