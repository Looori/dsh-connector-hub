import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globalSetup: ['./test/e2e/global-setup.ts'],
    include: [
      'test/**/*.test.ts',
      'packages/*/src/**/*.test.ts',
    ],
  },
})
