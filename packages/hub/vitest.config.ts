import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 整合測試的 until()（src/test/helpers.ts）最多等 10 秒；測試本身的逾時要比它長，
    // 機器忙（全套一起跑、同時建置）時才會由 until 報出「等不到什麼」，而不是被 5 秒的預設砍掉。
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
