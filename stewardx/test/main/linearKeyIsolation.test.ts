import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * P7-R6, gate 1 — Linear's API key cannot reach a spawned process or a log, by construction.
 *
 * StewardX records every spawned command in `activityLog`, and `cli.ts` feeds it. The Swift key was
 * safe only because it never went near either; this check keeps that an enforced property:
 *
 * 1. No Linear module reaches `main/cli.ts`, `main/activityLog.ts` or `child_process` through its
 *    relative imports, followed **transitively** — a direct-imports check misses a helper in between.
 * 2. No Linear module names `console`.
 * 3. Only `main/linearLookup.ts` references `readLinearKey`, outside the store that defines it. The
 *    settings UI gets the status, save and delete, never the key.
 * 4. Every source module named `linear*` is on the list below, and every listed module exists — so a
 *    rename or a new Linear module cannot slip past the check or leave it guarding nothing.
 *
 * Proven by violation, each run red and then removed: `shared/linearKey.ts` importing a throwaway
 * `shared/keyHelper.ts` that imports `../main/cli.ts` reddened rule 1; the same helper importing bare
 * `child_process` reddened it again, and `main/linearLookup.ts` importing a helper that imports
 * `activityLog.ts` did too; `main/linearIssue.ts` calling `console.log` reddened rule 2; a throwaway
 * `main/keyPeek.ts` importing `readLinearKey` reddened rule 3; a throwaway `main/linearShim.ts`
 * reddened rule 4, as did a list entry naming a module that does not exist.
 */

const SOURCE_ROOT = join(import.meta.dirname, '..', '..', 'src')

const LINEAR_MODULES = [
  'shared/linearIssue.ts',
  'shared/linearIssueId.ts',
  'shared/linearIssueRequest.ts',
  'shared/linearWorktreeName.ts',
  'shared/linearKey.ts',
  'main/linearIssue.ts',
  'main/linearKeyStore.ts',
  'main/linearLookup.ts',
]

const FORBIDDEN_MODULES = ['main/cli.ts', 'main/activityLog.ts']
const CHILD_PROCESS = /^(?:node:)?child_process$/

/**
 * Every module specifier in a static import or export, a dynamic `import()` or a `require()`. It may
 * also pick up a `from '…'` inside a comment; for this check an extra edge can only fail the test,
 * never pass it.
 */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g

const STORE_READ = /\breadLinearKey\b/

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
  return [...text.matchAll(SPECIFIER)].map((match) => match[1]!)
}

/** The modules and bare specifiers reachable from `start`. An unresolvable relative import fails loudly. */
async function closure(start: string, sources: ReadonlyMap<string, string>): Promise<{ modules: Set<string>; bare: Set<string> }> {
  const modules = new Set<string>()
  const bare = new Set<string>()
  const pending = [start]
  while (pending.length > 0) {
    const module = pending.pop()!
    if (modules.has(module)) continue
    const text = sources.get(module)
    if (text === undefined) throw new Error(`cannot resolve ${module}`)
    modules.add(module)
    for (const specifier of specifiers(text)) {
      if (!specifier.startsWith('.')) {
        bare.add(specifier)
        continue
      }
      const target = moduleName(resolve(SOURCE_ROOT, dirname(module), specifier))
      const candidates = [target, `${target}.ts`, `${target}/index.ts`]
      const found = candidates.find((candidate) => sources.has(candidate))
      if (found === undefined) throw new Error(`${module} imports ${specifier}, which resolves to no source module`)
      pending.push(found)
    }
  }
  return { modules, bare }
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

  it('keeps every Linear module from reaching the CLI runner, the activity log or child_process, even indirectly', async () => {
    const sources = await shippedSources()
    const reaches: string[] = []
    for (const module of LINEAR_MODULES) {
      const { modules, bare } = await closure(module, sources)
      for (const forbidden of FORBIDDEN_MODULES) if (modules.has(forbidden)) reaches.push(`${module} -> ${forbidden}`)
      for (const specifier of bare) if (CHILD_PROCESS.test(specifier)) reaches.push(`${module} -> ${specifier}`)
    }
    expect(reaches).toEqual([])
  })

  it('keeps every Linear module from naming console', async () => {
    const sources = await shippedSources()
    expect(LINEAR_MODULES.filter((module) => /\bconsole\b/.test(sources.get(module) ?? ''))).toEqual([])
  })

  it('lets only the lookup read the stored key', async () => {
    const sources = await shippedSources()
    const readers = [...sources].filter(([module, text]) => module !== 'main/linearKeyStore.ts' && STORE_READ.test(text)).map(([module]) => module)
    expect(readers).toEqual(['main/linearLookup.ts'])
    expect(sources.get('main/linearKeyStore.ts')).toMatch(/export async function readLinearKey\b/)
  })

  it('follows imports of every form, and resolves the closure through a helper', async () => {
    expect(specifiers("import { a } from './a.ts'\nexport { b } from \"../b.ts\"\nawait import('./c.ts')\nrequire('child_process')")).toEqual([
      './a.ts',
      '../b.ts',
      './c.ts',
      'child_process',
    ])
    const sources = new Map([
      ['shared/linearKey.ts', "import { h } from './helper.ts'"],
      ['shared/helper.ts', "import { runCli } from '../main/cli.ts'"],
      ['main/cli.ts', "import { spawn } from 'node:child_process'"],
    ])
    const { modules, bare } = await closure('shared/linearKey.ts', sources)
    expect([...modules].sort()).toEqual(['main/cli.ts', 'shared/helper.ts', 'shared/linearKey.ts'])
    expect([...bare]).toEqual(['node:child_process'])
  })
})
