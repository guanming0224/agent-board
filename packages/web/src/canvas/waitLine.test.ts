import { describe, expect, it } from 'vitest';
import type { Approval } from '@agent-board/protocol';
import { waitLine } from './waitLine';

const session = (
  over: Partial<{ status: string; statusDetail: string | null; lastLines: string[] }> = {},
) => ({ status: 'waiting_input', statusDetail: null, lastLines: [], ...over }) as never;

const approval = (over: Partial<Approval>): Approval => ({
  id: 'a1',
  sessionId: 's1',
  kind: 'permission',
  toolName: null,
  toolInput: null,
  suggestions: [],
  matchedRule: null,
  message: null,
  createdAt: '2026-12-06T00:00:00.000Z',
  ...over,
});

describe('waitLine（展開頁清單的一行說明，§31.1）', () => {
  it('權限請求：工具＋指令第一行', () => {
    expect(
      waitLine(session(), approval({ toolName: 'Bash', toolInput: { command: 'npm test\nmore' } })),
    ).toEqual({ kind: 'tool', tool: 'Bash', text: 'npm test' });
  });
  it('改檔：工具＋檔名', () => {
    const line = waitLine(
      session(),
      approval({
        toolName: 'Edit',
        toolInput: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
      }),
    );
    expect(line).toEqual({ kind: 'tool', tool: 'Edit', text: 'src/a.ts' });
  });
  it('提問：第一題；計畫：第一行有字的', () => {
    expect(
      waitLine(
        session(),
        approval({
          kind: 'question',
          toolInput: { questions: [{ question: '要用哪個？' }, { question: '第二題' }] },
        }),
      ),
    ).toEqual({ kind: 'question', text: '要用哪個？' });
    expect(
      waitLine(session(), approval({ kind: 'plan', toolInput: { plan: '\n# 計畫\n1. 做 A' } })),
    ).toEqual({ kind: 'plan', text: '# 計畫' });
  });
  it('沒有請求：錯誤用狀態說明，其他用最後一行輸出；都沒有就 null', () => {
    expect(
      waitLine(
        session({ status: 'error', statusDetail: 'API Error', lastLines: ['x'] }),
        undefined,
      ),
    ).toEqual({
      kind: 'text',
      text: 'API Error',
    });
    expect(waitLine(session({ lastLines: ['做完了', '  ', ''] }), undefined)).toEqual({
      kind: 'text',
      text: '做完了',
    });
    expect(waitLine(session(), undefined)).toBeNull();
  });
});
