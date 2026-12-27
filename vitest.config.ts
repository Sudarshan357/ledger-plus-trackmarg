import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Backend suites run against a real PostgreSQL started by the global setup (embedded, or the
    // database named by TEST_DATABASE_URL). Suites share that one database, so files run one at a
    // time; the concurrency tests create their own parallelism inside a file, deliberately.
    include: ['backend/src/**/*.test.ts', 'src/**/*.test.ts'],
    globalSetup: ['backend/src/test/globalSetup.ts'],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
