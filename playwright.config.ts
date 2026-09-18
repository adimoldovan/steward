import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './test/e2e',
  // Room for a cold first launch (see `openApp`) on top of a spec's own work.
  timeout: 180_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
})
