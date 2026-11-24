import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // DB tests run only when TEST_DATABASE_URL is set (see README).
    fileParallelism: false,
  },
});
