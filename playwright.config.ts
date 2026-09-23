import { defineConfig } from '@playwright/test'
import { cpus } from 'node:os'

export default defineConfig({
  testDir: './test/e2e',
  // Room for a cold first launch (see `openApp`) on top of a spec's own work.
  timeout: 180_000,
  // Per file, not per test. Every `launchApp` already builds its own fixture root, config directory
  // and Chromium profile, and `browser.spec.ts` binds port 0, so two files share nothing on disk —
  // the one exception is the system pasteboard, which every test that touches it takes
  // `withClipboard` for. Tests inside a file stay in order, which is what the specs that relaunch
  // onto their own fixture assume.
  //
  // `true` runs green and takes the same time, within the noise between two runs: the floor is the
  // total work over the worker count rather than any one file, so there is nothing left for it to
  // win. It is off because it costs rather than buys — every spec in the suite, and every one added
  // later, would have to be independent of the order its own tests run in. A file long enough to be
  // the critical path opts in by itself instead, as `markdownPreview.spec.ts` does.
  fullyParallel: false,
  // The cap is here to keep a laptop usable during a run. More workers do run the suite faster — the
  // floor is the total work over the worker count, and no one file comes near it — so raise this if
  // a machine has the cores to spare and nothing else to do with them.
  workers: Math.max(1, Math.min(6, cpus().length - 2)),
  reporter: 'list',
})
