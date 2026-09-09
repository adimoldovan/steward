import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    projects: [
      { test: { name: 'main', environment: 'node', include: ['test/**/*.test.ts'], exclude: ['test/renderer/**'] } },
      { test: { name: 'renderer', environment: 'happy-dom', include: ['test/renderer/**/*.test.ts'] } },
    ],
  },
})
