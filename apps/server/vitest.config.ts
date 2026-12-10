import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Tests must never reach a real provider or network (docs/02-RULES.md §11).
    testTimeout: 10_000,
  },
});
