import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: [
            'tests/runtime.test.ts',
            'tests/pipeline.test.ts',
            'tests/inline-check.test.ts',
          ],
          typecheck: {
            enabled: true,
            include: ['tests/**/*.test-d.ts'],
          },
        },
      },
      {
        test: {
          name: 'integration',
          include: ['tests/integration.test.ts'],
          testTimeout: 60_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
