import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    passWithNoTests: false,
    // SQLite + node:sqlite handles need the test process to be fully torn down.
    pool: 'forks',
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
