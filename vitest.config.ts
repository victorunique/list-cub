import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@domain': path.resolve(__dirname, 'src/domain'),
      '@contracts': path.resolve(__dirname, 'src/contracts'),
      '@db': path.resolve(__dirname, 'src/db'),
      '@worker': path.resolve(__dirname, 'src/worker'),
      '@web': path.resolve(__dirname, 'src/web'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    testTimeout: 30000,
  },
});
