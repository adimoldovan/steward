import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * A throwaway `HOME` for the whole suite.
 *
 * Tests that touch config set `STEWARD_CONFIG_DIR` themselves, but `configDir()` falls back to
 * `homedir()` when it is unset — and a write that outlives its own test's `afterEach` finds it
 * unset. One did: an archive-purge chain nobody awaited flushed an `ipc.test.ts` fixture over a
 * real `~/.config/steward/workspaces.json`, replacing the user's workspace list with a temp path.
 *
 * Pointing `HOME` at a sink makes that fallback harmless wherever it is reached, now or later,
 * instead of guarding the one chain that reached it. Reused rather than `mkdtemp`'d so runs don't
 * leave a directory each; two suites running at once would share it, which this repo never does.
 */
const HOME_SINK = join(tmpdir(), 'steward-vitest-home')
rmSync(HOME_SINK, { recursive: true, force: true })
mkdirSync(HOME_SINK, { recursive: true })

/**
 * Hides this checkout from git. A git call that loses its `cwd` runs in Vitest's own directory, and
 * there a discard test's `git clean -f -d` or `git restore` would act on the developer's real work
 * tree. `test/unit/chdirToHomeSink.ts` puts that directory in the sink, above which git finds no
 * repository; the ceiling covers a worker that chdirs back. Temp repositories are unaffected.
 */
const GIT_CEILING = dirname(fileURLToPath(import.meta.url))

/**
 * `init.defaultBranch`, for every `git` a test spawns. Apple's git defaults it to `main` and
 * Debian's to `master`, so a fixture that pushes `main` into a bare origin created without this
 * leaves that origin's HEAD pointing at a branch it does not have — the clone next to it then
 * warns, checks out an empty `master`, and the commit that follows dies with nothing staged. The
 * `HOME` sink above is what makes the difference visible: it hides the developer's own
 * `.gitconfig`, so a runner's git falls all the way through to its build-time default.
 *
 * Set through git's own `GIT_CONFIG_*` triple rather than by passing `-b main` at each `git init`,
 * because that flag would have to be remembered at every one of the twenty-one in this suite and
 * at every one added later. Only `init` and `clone` read the key, so applying it to every git a
 * test spawns costs nothing — and nothing under `src/` runs either, so it cannot hide a bug in the
 * app. It is command-line level rather than a file, so it also survives the
 * `GIT_CONFIG_GLOBAL=/dev/null` that `gitNetwork.test.ts` uses to ask for a git with no config:
 * harmless for this key, worth knowing before a second one is added.
 */
const GIT_CONFIG = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'init.defaultBranch', GIT_CONFIG_VALUE_0: 'main' }

const ENV = { HOME: HOME_SINK, GIT_CEILING_DIRECTORIES: GIT_CEILING, ...GIT_CONFIG }
const SETUP = ['./test/unit/chdirToHomeSink.ts']

export default defineConfig({
  test: {
    globals: true,
    projects: [
      { test: { name: 'main', environment: 'node', include: ['test/unit/**/*.test.ts'], exclude: ['test/unit/renderer/**'], env: ENV, setupFiles: SETUP } },
      { define: { STEWARD_BUILD: '"test"' }, test: { name: 'renderer', environment: 'happy-dom', include: ['test/unit/renderer/**/*.test.ts'], env: ENV, setupFiles: SETUP } },
      /**
       * Real `fs.watch`, so a real machine: macOS Seatbelt denies the FSEvents lookup and every
       * watch under an agent sandbox fails `EMFILE` at once. Left out of `npm test` and run by
       * `npm run test:live`, which `npm run ci` — and so the pre-push hook — includes. The same
       * split the e2e suite has, and for the same reason.
       */
      { test: { name: 'live-watch', environment: 'node', include: ['test/integration/**/*.test.ts'], env: ENV, setupFiles: SETUP } },
    ],
  },
})
