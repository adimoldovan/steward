import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * P7-R30 — mechanize the `cwd` rule. `runCli`'s `cwd` is optional but required in practice for `gh`:
 * `gh` discovers the repo from the git remote of that directory, so a call without one asks about
 * whatever repo the app happens to be sitting in — the account-mixing failure this phase exists to
 * prevent. Before this check, that rule lived only in `cli.ts`'s doc comment, so a later reader that
 * forgot it would get a *wrong answer*, not an error.
 *
 * Only `gitWorktree.ts`'s bridge probe is allowed to omit `cwd`: it has to survive a bridge path
 * that has stopped existing, so there is no directory to run in.
 *
 * Proven by violation: a throwaway `runCli(line, undefined)` call added to a disallowed module
 * reddened this check; removing it turned the check green again.
 */

const SOURCE_ROOT = join(import.meta.dirname, '..', '..', 'src')

const ALLOWED_TO_OMIT_CWD = new Set(['main/gitWorktree.ts'])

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

/**
 * The text of `runCli`'s second (`cwd`) argument, for every call site in `text` — found by tracking
 * paren/bracket/brace depth and string literals rather than a naive comma split, since the first
 * argument (a command-line expression) can itself contain nested calls and commas.
 */
function cwdArguments(text: string): string[] {
  const args: string[] = []
  const callSite = /\brunCli\s*\(/g
  let match: RegExpExecArray | null
  while ((match = callSite.exec(text)) !== null) {
    let depth = 0
    let argIndex = 0
    let current = ''
    let inString: string | null = null
    for (let i = match.index + match[0].length; i < text.length; i++) {
      const ch = text[i]!
      if (inString !== null) {
        current += ch
        if (ch === '\\') {
          i += 1
          current += text[i] ?? ''
        } else if (ch === inString) {
          inString = null
        }
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        inString = ch
        current += ch
      } else if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1
        current += ch
      } else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) {
          if (argIndex === 1) args.push(current.trim())
          break
        }
        depth -= 1
        current += ch
      } else if (ch === ',' && depth === 0) {
        if (argIndex === 1) {
          args.push(current.trim())
          break
        }
        argIndex += 1
        current = ''
      } else {
        current += ch
      }
    }
  }
  return args
}

describe('runCli’s cwd is never omitted outside gitWorktree.ts (P7-R30)', () => {
  it('finds the source tree it is meant to be guarding', async () => {
    const sources = await shippedSources()
    expect(sources.map((source) => source.module)).toContain('main/gitWorktree.ts')
  })

  it('reads the literal cwd argument off a real call site, not just the words near it', () => {
    expect(cwdArguments("runCli(line, undefined, { attributedTo: macPath, spawn: spawnFn })")).toEqual(['undefined'])
    expect(cwdArguments("runCli(issuesCommand(gh), cwd, options)")).toEqual(['cwd'])
    expect(cwdArguments("runCli(involvedCommand(gh, ','), cwd)")).toEqual(['cwd'])
  })

  it('lets only gitWorktree.ts call runCli with an undefined cwd', async () => {
    const sources = await shippedSources()
    const offenders = sources
      .filter((source) => !ALLOWED_TO_OMIT_CWD.has(source.module))
      .filter((source) => cwdArguments(source.text).includes('undefined'))
      .map((source) => source.module)

    expect(offenders).toEqual([])
  })

  it('still lets the bridge probe itself omit cwd', async () => {
    const sources = await shippedSources()
    const bridgeProbe = sources.find((source) => source.module === 'main/gitWorktree.ts')
    expect(bridgeProbe?.text).toBeDefined()
    expect(cwdArguments(bridgeProbe!.text)).toContain('undefined')
  })
})
