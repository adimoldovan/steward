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
 * It is enforced in three halves, because each alone has a hole the next one covers:
 *
 * 1. Only the modules named below may **import** `child_process`. A later task that wants to spawn
 *    `gh` from its own reader has to add itself here first, in a diff a reviewer sees.
 * 2. None of those modules except `cli.ts` may so much as **name** `gh` or `fizzy` — otherwise an
 *    already-allowed spawner could quietly learn to run them.
 * 3. Only the modules named below may **hold a `Spawn`-typed value**. A module handed an injected
 *    spawn function imports nothing and so passes both other rules while calling `gh` directly —
 *    and `remoteBridgeProbe` has exactly that signature today, benign only because it forwards to
 *    `runCli`. It is the signature sixteen later tasks will copy.
 *
 * The *command builders* later tasks write (`gh pr list --json …` and the like) are pure functions
 * that name both tools freely. That is the point: naming a tool is not spawning it, and the check
 * distinguishes the two by looking only at modules that can spawn.
 *
 * Proven by violation, once per rule: a throwaway `src/main/violator.ts` importing
 * `node:child_process` reddened rule 1, the bare `child_process` spelling reddened it again after
 * the regex was widened, allowlisting that same file reddened rule 2, and a module taking a
 * `spawnFn: Spawn` parameter reddened rule 3. All were removed.
 */

const SOURCE_ROOT = join(import.meta.dirname, '..', '..', '..', 'src')

/** Each module allowed to reach `child_process`, with the reason it is allowed to. */
const ALLOWED_SPAWNERS = new Map([
  ['main/cli.ts', 'the one `gh`/`fizzy` spawn site (P7-R1)'],
  ['main/git.ts', '`runGit` — `/usr/bin/git` as plain argv, never a shell'],
  ['main/externalApps.ts', 'the GUI bridges: VS Code and iTerm'],
  ['main/fileEnumerator.ts', "the palette's `rg`/`git ls-files` scanners"],
])

/**
 * Each module allowed to hold a `Spawn`-typed value, with the reason it is allowed to. A shorter
 * list than the spawners: `git.ts` and `fileEnumerator.ts` call `spawn` directly and never pass one
 * around, so neither names the type.
 */
const ALLOWED_SPAWN_HOLDERS = new Map([
  ['main/cli.ts', 'the injected spawn is `runCli`’s own test seam'],
  ['main/externalApps.ts', 'declares the type, and injects one into the GUI bridges'],
  ['main/gitWorktree.ts', 'forwards its injected spawn to `runCli`, never calls it'],
])

/**
 * An `import`, `require`, dynamic `import()` or `process.getBuiltinModule()` of the module — never a
 * mention of it in a comment. `getBuiltinModule` needs no import statement at all, so without it a
 * module could spawn `gh` while importing nothing.
 *
 * Not caught, a text check's ceiling: `createRequire(import.meta.url)('child_process')`,
 * `process.getBuiltinModule?.('child_process')` and `process['getBuiltinModule']('child_process')`.
 *
 * Both spellings, because Node and TypeScript accept the bare `'child_process'` and this project
 * ships no linter to forbid it: requiring the `node:` prefix would leave the whole gate one missing
 * prefix wide.
 */
const SPAWN_IMPORT =
  /(^\s*import\b[^\n]*['"](?:node:)?child_process['"])|(\b(?:require|import|getBuiltinModule)\s*\(\s*['"](?:node:)?child_process['"])/m

/**
 * The `Spawn` type as a whole word, which is how a module declares it holds one — as a parameter, a
 * field or a re-export. `SpawnPty` and `defaultSpawn` are different things and do not match.
 */
const SPAWN_TYPE = /\bSpawn\b/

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

  it('lets only the named modules import child_process, under either spelling', async () => {
    const sources = await shippedSources()
    const spawners = sources.filter((source) => SPAWN_IMPORT.test(source.text)).map((source) => source.module)

    expect([...spawners].sort()).toEqual([...ALLOWED_SPAWNERS.keys()].sort())
  })

  // MUTATION: a module handed a `Spawn` imports nothing and names no tool in a way either other rule
  // sees, so without this a reader could take `spawnFn` as a parameter and call `gh` with it.
  it('lets only the named modules hold a Spawn-typed value', async () => {
    const sources = await shippedSources()
    const holders = sources.filter((source) => SPAWN_TYPE.test(source.text)).map((source) => source.module)

    expect([...holders].sort()).toEqual([...ALLOWED_SPAWN_HOLDERS.keys()].sort())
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

  // MUTATION: dropping `(?:node:)?` from the regex leaves this red. A file importing the bare
  // specifier and calling `spawn('gh', …)` passed every rule before this round.
  it('catches the bare child_process spelling as well as the prefixed one', () => {
    expect(SPAWN_IMPORT.test("import { spawn } from 'child_process'")).toBe(true)
    expect(SPAWN_IMPORT.test('import { spawn } from "child_process"')).toBe(true)
    expect(SPAWN_IMPORT.test("const { spawn } = require('child_process')")).toBe(true)
    expect(SPAWN_IMPORT.test("await import('child_process')")).toBe(true)
  })

  it('catches process.getBuiltinModule, which reaches child_process with no import', () => {
    expect(SPAWN_IMPORT.test("process.getBuiltinModule('node:child_process').spawn('gh', [])")).toBe(true)
    expect(SPAWN_IMPORT.test('process.getBuiltinModule("child_process")')).toBe(true)
  })

  // MUTATION: `\bSpawn\b` must not be loosened to a substring match — `SpawnPty` and `defaultSpawn`
  // are the pty layer's, and matching them would put half the session code on the allowlist.
  it('reads the Spawn type as a whole word', () => {
    expect(SPAWN_TYPE.test('spawnFn: Spawn = nodeSpawn')).toBe(true)
    expect(SPAWN_TYPE.test('export type Spawn = typeof nodeSpawn')).toBe(true)
    expect(SPAWN_TYPE.test('private readonly spawn: SpawnPty = defaultSpawn')).toBe(false)
    expect(SPAWN_TYPE.test("import { spawn } from 'node:child_process'")).toBe(false)
  })
})
