import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { singleQuoted } from '../../../src/shared/shellQuoting.ts'

/**
 * Proves `singleQuoted`, the one quoting rule used everywhere, against a real `/bin/sh`. `test/` is
 * outside the one-spawn-site check that guards `src/`; this never touches `gh`, `fizzy`, or
 * `src/main/cli.ts`.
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

// Every spawn runs with a PATH/HOME that resolve to nothing and from a throwaway directory, so a
// value that broke out of its quotes could neither find a command nor write into the repo.
const SANDBOX_ENV = {
  PATH: '/nonexistent/steward-shell-quoting-oracle-sandbox',
  HOME: '/nonexistent/steward-shell-quoting-oracle-sandbox',
}

const sandboxCwd = mkdtempSync(join(tmpdir(), 'steward-shell-quoting-oracle-'))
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
