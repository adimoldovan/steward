import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()` — the same reason `panesCss.test.ts` gives.
const here = dirname(fileURLToPath(import.meta.url))
const main = readFileSync(join(here, '..', '..', 'src', 'main', 'main.ts'), 'utf8')

/**
 * Steward stops no terminal at quit (survey §1, §8.32); the children die with the process. Phase 2
 * overrode that with `app.on('will-quit', () => sessions.disposeAll())`, and the override aborted
 * the app: node-pty delivers a pty's exit back through an N-API thread-safe function, and one that
 * lands during `node::Environment::RunCleanup()` makes
 * `Napi::Error::ThrowAsJavaScriptException` throw a C++ exception nothing can catch.
 *
 * Both halves were measured on this machine, not reasoned about. An Electron script that kills a
 * pty from `will-quit` aborted 5/5, with the same stack as the 17 crash reports of 9 Sep; the same
 * script without the kill aborted 0/5. In that second script the login shell and its child were
 * both gone from `ps` after the app exited, so nothing leaks by leaving them.
 *
 * The rule is the absence of a line, so there is no seam to call and the source is read instead.
 */
describe('the quit path', () => {
  it('registers no quit handler, so no pty is killed while Node tears down', () => {
    expect(main).not.toMatch(/'(will|before)-quit'/)
  })
})
