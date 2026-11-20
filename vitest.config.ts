import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    conditions: ['development', 'import', 'default'],
  },
  test: {
    environment: 'node',
    testTimeout: 25000,
    maxWorkers: 4,
    include: [
      'packages/*/test/**/*.test.ts',
      'apps/*/test/**/*.test.ts',
      'tests/e2e/**/*.test.ts',
    ],
  },
});
