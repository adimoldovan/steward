import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

/**
 * Hides this checkout from git. A git call that loses its `cwd` runs in Vitest's own directory, and
 * there a discard test's `git clean -f -d` or `git restore` would act on the developer's real work
 * tree. `test/unit/chdirToHomeSink.ts` puts that directory in the sink, above which git finds no
 * repository; the ceiling covers a worker that chdirs back. Temp repositories are unaffected.
 */
const GIT_CEILING = dirname(fileURLToPath(import.meta.url))
const ENV = { HOME: HOME_SINK, GIT_CEILING_DIRECTORIES: GIT_CEILING }
const SETUP = ['./test/unit/chdirToHomeSink.ts']

export default defineConfig({
  test: {
    globals: true,
    projects: [
      { test: { name: 'main', environment: 'node', include: ['test/unit/**/*.test.ts'], exclude: ['test/unit/renderer/**'], env: ENV, setupFiles: SETUP } },
      { test: { name: 'renderer', environment: 'happy-dom', include: ['test/unit/renderer/**/*.test.ts'], env: ENV, setupFiles: SETUP } },
    ],
  },
})
