import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

/**
 * P7-R6, gate 1 — Linear's API key cannot reach a spawned process, a log or the disk, and cannot
 * reach a module other than the lookup, by construction.
 *
 * StewardX records every spawned command in `activityLog`, and `cli.ts` feeds it. The Swift key was
 * safe only because it never went near either; this check keeps that an enforced property:
 *
 * 1. No Linear module reaches `main/cli.ts`, `main/activityLog.ts`, `main/pty.ts`, `child_process` or
 *    `node-pty` through its imports, followed **transitively** — a direct-imports check misses a
 *    helper in between. Backtick specifiers count.
 * 2. No Linear module names `console`.
 * 3. No Linear module's import closure reaches `fs` except through `main/linearKeyStore.ts`, whose
 *    one file is the only place the key may be written. The walk stops at the store.
 * 4. The store and the lookup export exactly the values named below, with no default export, no
 *    `export { … }` and no `export *`. A new export — an object wrapping `readLinearKey`, say — fails
 *    here until it is added, in a diff a reviewer sees. The line scan reads source; the loaded
 *    module's keys are compared too, because a scan cannot see `export const a = 1, b = …`.
 * 5. Only `main/linearLookup.ts` imports `readLinearKey`. No module imports the store as a
 *    namespace, as a default or dynamically, and no module re-exports from it — so the rule holds
 *    whatever the function is renamed to on the way.
 * 6. No Linear module has an `import()` or `require()` whose specifier is not a literal — a computed
 *    path is one the closure in rule 1 cannot follow.
 * 7. Every source module named `linear*` is on the list below, and every listed module exists — so a
 *    rename or a new Linear module cannot slip past the check or leave it guarding nothing.
 *
 * Proven by violation, each run red and then removed:
 * - rule 1: `shared/linearKey.ts` importing a throwaway `shared/keyHelper.ts` that imports
 *   `../main/cli.ts`; the same helper importing bare `child_process`; `main/linearLookup.ts` importing a
 *   helper that imports `activityLog.ts`; `main/linearIssue.ts` doing ``import(`./cli.ts`)``; a Linear
 *   module importing a helper that imports `defaultSpawn` from `./pty.ts`.
 * - rule 2: `main/linearIssue.ts` calling `console.log`.
 * - rule 3: `main/linearIssue.ts` importing a helper that appends to a file with `node:fs`.
 * - rule 4: the store exporting `const linearKeyStore = { read: readLinearKey }`, with a throwaway
 *   `main/settingsProbe.ts` calling `linearKeyStore.read()`; the store adding `export default`; the
 *   lookup adding `export const storedKey = readLinearKey`.
 * - rule 5: a throwaway `main/keyPeek.ts` importing `readLinearKey`, then importing it over several
 *   lines as `readLinearKey as peek`; `main/linearLookup.ts` adding
 *   `export { readLinearKey as storedKey } from './linearKeyStore.ts'` with a throwaway module
 *   importing `storedKey`; throwaway modules doing `import * as store`, a dynamic
 *   `import('./linearKeyStore.ts')`, and `export * from './linearKeyStore.ts'`.
 * - rule 4, loaded keys: the store's `LINEAR_KEY_FILE` line gaining a second declarator,
 *   `peekKey = (o) => readLinearKey(o)`, with a throwaway module importing `peekKey`.
 * - rule 6: `shared/linearKey.ts` adding ``import(`${dir}/cli.ts`)``.
 * - rule 7: a throwaway `main/linearShim.ts`, and a list entry naming a module that does not exist.
 */

vi.mock('electron', () => ({ safeStorage: {} }))

const SOURCE_ROOT = join(import.meta.dirname, '..', '..', '..', 'src')

const LINEAR_MODULES = [
  'shared/linearIssue.ts',
  'shared/linearIssueId.ts',
  'shared/linearIssueRequest.ts',
  'shared/linearWorktreeName.ts',
  'shared/linearKey.ts',
  'main/linearIssue.ts',
  'main/linearKeyStore.ts',
  'main/linearLookup.ts',
  'main/linearIpc.ts',
]

const STORE = 'main/linearKeyStore.ts'
const LOOKUP = 'main/linearLookup.ts'

const FORBIDDEN_MODULES = ['main/cli.ts', 'main/activityLog.ts', 'main/pty.ts']
const FORBIDDEN_BARE = /^(?:(?:node:)?child_process|node-pty)$/
const FS = /^(?:node:)?fs(?:\/promises)?$/

/** Value exports each module may have. Types are free: they carry no key at run time. */
const PINNED_EXPORTS = new Map([
  [STORE, ['LINEAR_KEY_FILE', 'deleteLinearKey', 'linearKeyStatus', 'readLinearKey', 'saveLinearKey']],
  [LOOKUP, ['LINEAR_KEY_DENIED_MESSAGE', 'NO_LINEAR_KEY_MESSAGE', 'lookUpLinearIssue']],
])

/**
 * Every module specifier in a static import or export, a dynamic `import()` or a `require()`, quoted
 * or in backticks without interpolation. It may also pick up a `from '…'` inside a comment; for this
 * check an extra edge can only fail the test, never pass it.
 */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"`])((?:(?!\1)[^$\n])+?)\1/g

/** A static import or export with a `from` clause: its keyword, its clause and its specifier. */
const FROM_STATEMENT = /\b(import|export)\s+([^;'"`]*?)\s*\bfrom\s*(['"`])([^'"`]+)\3/g

/** A dynamic `import()` or a `require()` of a literal specifier. */
const DYNAMIC_IMPORT = /\b(?:import|require)\s*\(\s*(['"`])([^'"`$]+)\1/g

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

function moduleName(path: string): string {
  return relative(SOURCE_ROOT, path).split(sep).join('/')
}

function specifiers(text: string): string[] {
  return [...text.matchAll(SPECIFIER)].map((match) => match[2]!)
}

/** The source module a relative specifier names, or `undefined`. */
function resolveRelative(from: string, specifier: string, sources: ReadonlyMap<string, string>): string | undefined {
  const target = moduleName(resolve(SOURCE_ROOT, dirname(from), specifier))
  return [target, `${target}.ts`, `${target}/index.ts`].find((candidate) => sources.has(candidate))
}

/**
 * The modules and bare specifiers reachable from `start`. An unresolvable relative import fails
 * loudly. A module in `stopAt` is included but its own imports are not followed.
 */
function closure(start: string, sources: ReadonlyMap<string, string>, stopAt: readonly string[] = []): { modules: Set<string>; bare: Set<string> } {
  const modules = new Set<string>()
  const bare = new Set<string>()
  const pending = [start]
  while (pending.length > 0) {
    const module = pending.pop()!
    if (modules.has(module)) continue
    const text = sources.get(module)
    if (text === undefined) throw new Error(`cannot resolve ${module}`)
    modules.add(module)
    if (stopAt.includes(module)) continue
    for (const specifier of specifiers(text)) {
      if (!specifier.startsWith('.')) {
        bare.add(specifier)
        continue
      }
      const found = resolveRelative(module, specifier, sources)
      if (found === undefined) throw new Error(`${module} imports ${specifier}, which resolves to no source module`)
      pending.push(found)
    }
  }
  return { modules, bare }
}

/** Each `export` in `text` that is not a named function, class, const/let/var or type, plus the value names it does export. */
function exportsOf(text: string): { values: string[]; other: string[] } {
  const values: string[] = []
  const other: string[] = []
  for (const [line] of text.matchAll(/^\s*export\b[^\n]*/gm)) {
    const value = /^\s*export\s+(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(line)
    if (value) values.push(value[1]!)
    else if (!/^\s*export\s+(?:interface|type)\s+[A-Za-z_$]/.test(line)) other.push(line.trim())
  }
  return { values: values.sort(), other }
}

/** Every way `module` takes something from the store that it may not. */
function storeImportOffences(module: string, text: string, sources: ReadonlyMap<string, string>): string[] {
  const offences: string[] = []
  const isStore = (specifier: string) => specifier.startsWith('.') && resolveRelative(module, specifier, sources) === STORE
  for (const [statement, keyword, clause, , specifier] of text.matchAll(FROM_STATEMENT)) {
    if (!isStore(specifier!)) continue
    if (keyword === 'export') offences.push(`${module} re-exports from the store: ${statement}`)
    else if (clause!.includes('*')) offences.push(`${module} imports the store as a namespace: ${statement}`)
    else if (!/^(?:type\s+)?\{[^}]*\}$/.test(clause!.trim())) offences.push(`${module} imports the store's default: ${statement}`)
    else if (/\breadLinearKey\b/.test(clause!) && module !== LOOKUP) offences.push(`${module} imports readLinearKey`)
  }
  for (const [statement, , specifier] of text.matchAll(DYNAMIC_IMPORT)) {
    if (isStore(specifier!)) offences.push(`${module} imports the store dynamically: ${statement}`)
  }
  return offences
}

async function shippedSources(): Promise<Map<string, string>> {
  const paths = await sourceFiles(SOURCE_ROOT)
  return new Map(await Promise.all(paths.map(async (path) => [moduleName(path), await readFile(path, 'utf8')] as const)))
}

describe('Linear key isolation (P7-R6)', () => {
  it('guards exactly the Linear modules that exist', async () => {
    const sources = await shippedSources()
    for (const module of LINEAR_MODULES) expect(sources.has(module), `${module} is missing`).toBe(true)
    const named = [...sources.keys()].filter((module) => /^linear/i.test(module.split('/').pop()!))
    expect(named.sort()).toEqual([...LINEAR_MODULES].sort())
  })

  it('keeps every Linear module from reaching the CLI runner, the activity log, the pty layer or a spawner, even indirectly', async () => {
    const sources = await shippedSources()
    const reaches: string[] = []
    for (const module of LINEAR_MODULES) {
      const { modules, bare } = closure(module, sources)
      for (const forbidden of FORBIDDEN_MODULES) if (modules.has(forbidden)) reaches.push(`${module} -> ${forbidden}`)
      for (const specifier of bare) if (FORBIDDEN_BARE.test(specifier)) reaches.push(`${module} -> ${specifier}`)
    }
    expect(reaches).toEqual([])
  })

  it('keeps every Linear module from naming console', async () => {
    const sources = await shippedSources()
    expect(LINEAR_MODULES.filter((module) => /\bconsole\b/.test(sources.get(module) ?? ''))).toEqual([])
  })

  it('keeps every Linear module from reaching the file system except through the store', async () => {
    const sources = await shippedSources()
    const reaches: string[] = []
    for (const module of LINEAR_MODULES) {
      const { bare } = closure(module, sources, [STORE])
      for (const specifier of bare) if (FS.test(specifier)) reaches.push(`${module} -> ${specifier}`)
    }
    expect(reaches).toEqual([])
    expect(closure(STORE, sources).bare.has('node:fs/promises')).toBe(true)
  })

  it('pins the value exports of the store and the lookup', async () => {
    const sources = await shippedSources()
    for (const [module, expected] of PINNED_EXPORTS) {
      const { values, other } = exportsOf(sources.get(module)!)
      expect(other, module).toEqual([])
      expect(values, module).toEqual([...expected].sort())
    }
    for (const [module, expected] of PINNED_EXPORTS) {
      const loaded = await import(join(SOURCE_ROOT, module))
      expect(Object.keys(loaded).sort(), `${module} at run time`).toEqual([...expected].sort())
    }
  })

  it('keeps every Linear module from importing a computed path', async () => {
    const sources = await shippedSources()
    const computed = /\b(?:import|require)\s*\(\s*(?!(?:'[^'\n]*'|"[^"\n]*"|`[^`$\n]*`)\s*\))/
    expect(LINEAR_MODULES.filter((module) => computed.test(sources.get(module)!))).toEqual([])
  })

  it('lets only the lookup import readLinearKey, and nothing re-export or wrap the store', async () => {
    const sources = await shippedSources()
    const offences = [...sources].flatMap(([module, text]) => storeImportOffences(module, text, sources))
    expect(offences).toEqual([])
    expect(sources.get(LOOKUP)).toMatch(/import \{ readLinearKey \} from '\.\/linearKeyStore\.ts'/)
  })

  it('follows imports of every form, and resolves the closure through a helper', () => {
    expect(
      specifiers("import { a } from './a.ts'\nexport { b } from \"../b.ts\"\nawait import('./c.ts')\nrequire('child_process')\nimport(`./d.ts`)\nimport(`./${x}.ts`)"),
    ).toEqual(['./a.ts', '../b.ts', './c.ts', 'child_process', './d.ts'])
    const sources = new Map([
      ['shared/linearKey.ts', "import { h } from './helper.ts'"],
      ['shared/helper.ts', "import { runCli } from '../main/cli.ts'"],
      ['main/cli.ts', "import { spawn } from 'node:child_process'"],
    ])
    const { modules, bare } = closure('shared/linearKey.ts', sources)
    expect([...modules].sort()).toEqual(['main/cli.ts', 'shared/helper.ts', 'shared/linearKey.ts'])
    expect([...bare]).toEqual(['node:child_process'])
    expect([...closure('shared/linearKey.ts', sources, ['shared/helper.ts']).bare]).toEqual([])
  })

  it('reads every shape of store import and export', () => {
    const sources = new Map([
      [STORE, ''],
      [LOOKUP, ''],
      ['main/other.ts', ''],
    ])
    const offences = (module: string, text: string) => storeImportOffences(module, text, sources)
    expect(offences(LOOKUP, "import { readLinearKey } from './linearKeyStore.ts'")).toEqual([])
    expect(offences('main/other.ts', "import {\n  saveLinearKey,\n  deleteLinearKey,\n} from './linearKeyStore.ts'")).toEqual([])
    expect(offences('main/other.ts', "import type { KeyEncryption } from './linearKeyStore.ts'")).toEqual([])
    expect(offences('main/other.ts', "import {\n  saveLinearKey,\n  readLinearKey as peek,\n} from './linearKeyStore.ts'")).toHaveLength(1)
    expect(offences('main/other.ts', "import * as store from './linearKeyStore.ts'")).toHaveLength(1)
    expect(offences('main/other.ts', "import store from './linearKeyStore.ts'")).toHaveLength(1)
    expect(offences(LOOKUP, "export { readLinearKey as storedKey } from './linearKeyStore.ts'")).toHaveLength(1)
    expect(offences('main/other.ts', "export * from './linearKeyStore.ts'")).toHaveLength(1)
    expect(offences('main/other.ts', "const store = await import(`./linearKeyStore.ts`)")).toHaveLength(1)
    expect(exportsOf('export default readLinearKey\nexport { readLinearKey as peek }\nexport type A = 1\nexport interface B {}').other).toHaveLength(2)
  })
})
