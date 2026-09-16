import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

/**
 * A throwaway `HOME` for the whole suite.
 *
 * Tests that touch config set `STEWARDX_CONFIG_DIR` themselves, but `configDir()` falls back to
 * `homedir()` when it is unset — and a write that outlives its own test's `afterEach` finds it
 * unset. One did: an archive-purge chain nobody awaited flushed an `ipc.test.ts` fixture over a
 * real `~/.config/stewardx/workspaces.json`, replacing the user's workspace list with a temp path.
 * `stewardConfigDir()` has the same fallback, into a directory StewardX must never write to at all.
 *
 * Pointing `HOME` at a sink makes that fallback harmless wherever it is reached, now or later,
 * instead of guarding the one chain that reached it. Reused rather than `mkdtemp`'d so runs don't
 * leave a directory each; two suites running at once would share it, which this repo never does.
 */
const HOME_SINK = join(tmpdir(), 'stewardx-vitest-home')
rmSync(HOME_SINK, { recursive: true, force: true })
mkdirSync(HOME_SINK, { recursive: true })

export default defineConfig({
  test: {
    globals: true,
    projects: [
      { test: { name: 'main', environment: 'node', include: ['test/**/*.test.ts'], exclude: ['test/renderer/**'], env: { HOME: HOME_SINK } } },
      { test: { name: 'renderer', environment: 'happy-dom', include: ['test/renderer/**/*.test.ts'], env: { HOME: HOME_SINK } } },
    ],
  },
})
