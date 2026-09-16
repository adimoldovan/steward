import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * P7-R1 — the one-spawn-site check. `gh` and `fizzy` run from exactly one module, `src/main/cli.ts`,
 * because that is where the remote-workspace decision is made. An unprefixed `gh` call from a remote
 * workspace queries the *personal* repo's API with the *work* token, which is the account mixing
 * remote workspaces exist to prevent — so the rule is held by construction rather than by every one
 * of sixteen later tasks remembering it.
 *
 * It is enforced in two halves, because either alone has a hole:
 *
 * 1. Only the modules named below may reach `node:child_process` at all. A later task that wants to
 *    spawn `gh` from its own reader has to add itself here first, in a diff a reviewer sees.
 * 2. None of those modules except `cli.ts` may so much as name `gh` or `fizzy` — otherwise an
 *    already-allowed spawner could quietly learn to run them.
 *
 * The *command builders* later tasks write (`gh pr list --json …` and the like) are pure functions
 * that name both tools freely. That is the point: naming a tool is not spawning it, and the check
 * distinguishes the two by looking only at modules that can spawn.
 *
 * Proven by violation: a throwaway `src/main/violator.ts` importing `node:child_process` reddened
 * the first test, and allowlisting that same file reddened the second, before both were removed.
 */

const SOURCE_ROOT = join(import.meta.dirname, '..', '..', 'src')

/** Each module allowed to reach `node:child_process`, with the reason it is allowed to. */
const ALLOWED_SPAWNERS = new Map([
  ['main/cli.ts', 'the one `gh`/`fizzy` spawn site (P7-R1)'],
  ['main/git.ts', '`runGit` — `/usr/bin/git` as plain argv, never a shell'],
  ['main/externalApps.ts', 'the GUI bridges: VS Code and iTerm'],
  ['main/fileEnumerator.ts', "the palette's `rg`/`git ls-files` scanners"],
])

/** An `import`, `require` or dynamic `import()` of the module — never a mention of it in a comment. */
const SPAWN_IMPORT = /(^\s*import\b[^\n]*['"]node:child_process['"])|(\b(?:require|import)\s*\(\s*['"]node:child_process['"])/m

/** The two tool tokens as whole words, so `through` and `high` don't match and `gh pr` does. */
const TOOL_TOKEN = /\b(gh|fizzy)\b/i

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

describe('one spawn site for gh and fizzy (P7-R1)', () => {
  it('finds the source tree it is meant to be guarding', async () => {
    const sources = await shippedSources()
    expect(sources.length).toBeGreaterThan(40)
    expect(sources.map((source) => source.module)).toContain('main/cli.ts')
  })

  it('lets only the named modules reach node:child_process', async () => {
    const sources = await shippedSources()
    const spawners = sources.filter((source) => SPAWN_IMPORT.test(source.text)).map((source) => source.module)

    expect([...spawners].sort()).toEqual([...ALLOWED_SPAWNERS.keys()].sort())
  })

  it('keeps every other spawner from naming gh or fizzy', async () => {
    const sources = await shippedSources()
    const offenders = sources
      .filter((source) => ALLOWED_SPAWNERS.has(source.module) && source.module !== 'main/cli.ts')
      .filter((source) => TOOL_TOKEN.test(source.text))
      .map((source) => source.module)

    expect(offenders).toEqual([])
  })

  // MUTATION: the regex above must read imports, not prose. Four modules discuss
  // `node:child_process` in their comments without importing it, and a check that matched the bare
  // string would fail on all four and then be "fixed" by allowlisting half the app.
  it('reads imports, not mentions of the module in comments', async () => {
    const sources = await shippedSources()
    const mentioners = sources.filter((source) => source.text.includes('node:child_process')).map((source) => source.module)

    expect(mentioners.length).toBeGreaterThan(ALLOWED_SPAWNERS.size)
    expect(SPAWN_IMPORT.test('// pulls in `node:child_process` through `git.ts`')).toBe(false)
    expect(SPAWN_IMPORT.test("import { spawn } from 'node:child_process'")).toBe(true)
    expect(SPAWN_IMPORT.test("const { spawn } = require('node:child_process')")).toBe(true)
    expect(SPAWN_IMPORT.test("await import('node:child_process')")).toBe(true)
  })
})
