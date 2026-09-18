import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { singleQuoted } from '../../../src/shared/shellQuoting.ts'

/**
 * P7-R21: `singleQuoted` is the one quoting rule the port uses everywhere, replacing the Swift's
 * two — `singleQuoted` for user text, plain double-quoting (`GitHubPullRequestsReader
 * .involvedCommand` / `.reviewRequestedCommand`) for its two fixed `--search` literals. Proves,
 * by differential comparison against a real `/bin/sh`, that the two rules mostly agree (which is
 * why the double-quoted one reads as safe in the Swift) but diverge on a real, named set of
 * inputs (which is why the port drops it). `test/` is outside the one-spawn-site check that
 * guards `src/`; this never touches `gh`, `fizzy`, or `src/main/cli.ts`.
 */

const METACHARACTERS = [
  "'", '"', '\\', '`', '$', ' ', ';', '|', '&', '(', ')', '*', '?', '[', ']', '{', '}', '~', '!',
  '#', '<', '>', '\n', 'a',
]

const HAND_PICKED = ['$(touch pwned)', '`id`', `a'b"c`, 'involves:@me', '$HOME', "it's", '']

function generatedCorpus(): string[] {
  const values: string[] = [...METACHARACTERS]
  for (const a of METACHARACTERS) {
    for (const b of METACHARACTERS) {
      values.push(a + b)
    }
  }
  return values
}

const CORPUS = [...generatedCorpus(), ...HAND_PICKED]

// A PATH/HOME that resolve to nothing, so a double-quoted value that breaks out into command
// substitution (`$(touch pwned)` is in HAND_PICKED) fails to find the command instead of running it.
const SANDBOX_ENV = {
  PATH: '/nonexistent/stewardx-shell-quoting-oracle-sandbox',
  HOME: '/nonexistent/stewardx-shell-quoting-oracle-sandbox',
}

// A double-quoted value can also break out into an unquoted `>` (both are in METACHARACTERS),
// which the shell reads as a real redirection — confirmed by running this oracle without `cwd`
// set: it wrote files into the repo root named after the corrupted trailing script text. Every
// spawn below runs from a throwaway directory so that redirection lands there, not in the repo.
// No corpus value carries a `/`, so a corrupted one cannot name a path outside that directory
// either. Adding `/` to the alphabet would give up that second half of the containment.
const sandboxCwd = mkdtempSync(join(tmpdir(), 'stewardx-shell-quoting-oracle-'))
afterAll(() => rmSync(sandboxCwd, { recursive: true, force: true }))

function runShellScript(script: string): string[] | null {
  let raw: string
  try {
    raw = execFileSync('/bin/sh', ['-c', script], {
      encoding: 'utf8',
      env: SANDBOX_ENV,
      cwd: sandboxCwd,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return null
  }
  const parts = raw.split('\0')
  parts.pop() // trailing empty segment after the final NUL
  return parts
}

/**
 * Resolves each value's round trip through `quote` in as few spawns as possible. A value whose
 * quoted form is unterminated (an unbalanced `"` or backtick) swallows the rest of the script, so
 * a failed batch is bisected until the bad input is isolated rather than corrupting its
 * neighbours' results.
 */
function roundTrip(values: string[], quote: (value: string) => string): (string | null)[] {
  if (values.length === 0) return []
  const script = values.map((v) => `printf '%s\\0' ${quote(v)}`).join('\n')
  const parts = runShellScript(script)
  if (parts !== null && parts.length === values.length) {
    return parts
  }
  if (values.length === 1) {
    return [null]
  }
  const mid = Math.ceil(values.length / 2)
  return [...roundTrip(values.slice(0, mid), quote), ...roundTrip(values.slice(mid), quote)]
}

const doubleQuoted = (value: string): string => '"' + value + '"'

describe('the generated corpus', () => {
  it('has the expected size, so a broken generator fails loudly', () => {
    const expected = METACHARACTERS.length + METACHARACTERS.length ** 2 + HAND_PICKED.length
    expect(METACHARACTERS.length).toBe(24)
    expect(expected).toBe(607)
    expect(CORPUS.length).toBe(expected)
  })
})

describe('singleQuoted, proven against a real shell', () => {
  it('round-trips every corpus value byte for byte, in one spawn for the whole corpus', () => {
    const script = CORPUS.map((v) => `printf '%s\\0' ${singleQuoted(v)}`).join('\n')
    const parts = runShellScript(script)
    expect(parts).not.toBeNull()
    expect(parts).toEqual(CORPUS)
  })
})

describe('the double-quoted rule, differentially, against the same corpus', () => {
  const results = roundTrip(CORPUS, doubleQuoted)
  const broken = CORPUS.filter((v, i) => results[i] !== v)

  it('round-trips most of the corpus — why the asymmetry looks safe in the Swift', () => {
    expect(broken.length).toBeLessThan(CORPUS.length)
    expect(CORPUS.length - broken.length).toBeGreaterThan(CORPUS.length / 2)
  })

  it('corrupts or breaks out of a non-empty, named set of inputs', () => {
    expect(broken.length).toBeGreaterThan(0)
    expect(broken).toContain('$$')
    expect(broken).toContain('`')
    expect(broken).toContain('\\')
  })
})

describe('the two fixed @me search terms', () => {
  const literals = ['involves:@me', 'review-requested:@me']

  it('reach the shell as the same single argument under singleQuoted as under the double-quoted form', () => {
    for (const literal of literals) {
      const [single] = roundTrip([literal], singleQuoted)
      const [double] = roundTrip([literal], doubleQuoted)
      expect(single).toBe(literal)
      expect(double).toBe(literal)
    }
  })
})
