import { describe, expect, it } from 'vitest';
import { newerBuild } from './newVersionModel';

describe('newerBuild（新版提示，CONTRACTS §34）', () => {
  const now = { version: '0.1.20', buildId: 'bbb' };
  it('buildId 和開頁時不同才提示', () => {
    expect(newerBuild('aaa', now)).toEqual(now);
    expect(newerBuild('bbb', now)).toBeNull();
  });
  it('開頁時沒記到、或現在問不到，都不提示', () => {
    expect(newerBuild(null, now)).toBeNull();
    expect(newerBuild('aaa', null)).toBeNull();
  });
});
