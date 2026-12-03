import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    exclude: ['**/node_modules/**', '**/dist/**', '**/*.pg.test.ts'],
  },
});
