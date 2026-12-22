import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules/**', 'dist/**', 'demo-target/**', '.nightshift/**'],
    environment: 'node',
    // The integration suites also spawn Git and sandboxed Node workers.
    maxWorkers: process.platform === 'win32' ? 2 : undefined,
    globals: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      exclude: [
        '**/*.d.ts',
        'src/dashboard/public/**',
        'src/cli.ts',
      ],
    },
  },
});
