import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * P7-R30 / P7-R35 — `runCli`'s `cwd` is required in practice for `gh`: `gh` discovers the repo from
 * the git remote of that directory, so a call without one asks about whatever repo the app happens
 * to be sitting in — the account-mixing failure this phase exists to prevent.
 *
 * The rule used to be a text check that walked each `runCli(` call site looking for a literal
 * `undefined` second argument. P7-R35 replaced the mechanism: `cli.ts` now types `cwd` as
 * `string | typeof NO_WORKING_DIRECTORY` (never `string | undefined`), so a caller can no longer omit
 * a directory by forwarding an optional string the type system already knows may be missing — that
 * is now a compile error, not something only a source-scan could catch. What is left for a text check
 * is narrower and exact: only `gitWorktree.ts`'s bridge probe may *name* `NO_WORKING_DIRECTORY` at
 * all, since naming it is the only way to pass it.
 *
 * Shapes this check catches:
 * - a disallowed module importing or otherwise spelling `NO_WORKING_DIRECTORY` (proven by violation
 *   below: a throwaway `main/violatorCwd.ts` naming it reddened this check; removed once confirmed).
 *
 * Shapes it no longer needs to catch, now that the compiler owns them:
 * - a literal `undefined` passed as `cwd` — doesn't type-check, `cwd` has no `undefined` in its type.
 * - a `string | undefined` variable forwarded as `cwd` — doesn't type-check, not assignable.
 * - the `cwd` argument omitted entirely — doesn't type-check, `cwd` is a required parameter.
 */

const SOURCE_ROOT = join(import.meta.dirname, '..', '..', '..', 'src')

/** `cli.ts` defines and exports the sentinel, so it necessarily names it too — it isn't a "caller" this check is about. */
const DEFINITION_MODULE = 'main/cli.ts'

const ALLOWED_TO_NAME_SENTINEL = new Set(['main/gitWorktree.ts'])

const SENTINEL_NAME = /\bNO_WORKING_DIRECTORY\b/

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return sourceFiles(path)
      return entry.isFile() && entry.name.endsWith('.ts') ? [path] : []
    }),
  )
  return files.flat()
}

async function shippedSources(): Promise<Array<{ module: string; text: string }>> {
  const paths = await sourceFiles(SOURCE_ROOT)
  return Promise.all(
    paths.map(async (path) => ({
      module: relative(SOURCE_ROOT, path).split(sep).join('/'),
      text: await readFile(path, 'utf8'),
    })),
  )
}

describe('only gitWorktree.ts may pass NO_WORKING_DIRECTORY to runCli (P7-R30, P7-R35)', () => {
  it('finds the source tree it is meant to be guarding', async () => {
    const sources = await shippedSources()
    expect(sources.map((source) => source.module)).toContain('main/gitWorktree.ts')
  })

  it('lets only gitWorktree.ts name the sentinel, outside its own definition in cli.ts', async () => {
    const sources = await shippedSources()
    const namers = sources
      .filter((source) => source.module !== DEFINITION_MODULE)
      .filter((source) => SENTINEL_NAME.test(source.text))
      .map((source) => source.module)

    expect([...namers].sort()).toEqual([...ALLOWED_TO_NAME_SENTINEL].sort())
  })

  it('still lets the bridge probe itself name the sentinel', async () => {
    const sources = await shippedSources()
    const bridgeProbe = sources.find((source) => source.module === 'main/gitWorktree.ts')
    expect(bridgeProbe?.text).toBeDefined()
    expect(SENTINEL_NAME.test(bridgeProbe!.text)).toBe(true)
  })
})
