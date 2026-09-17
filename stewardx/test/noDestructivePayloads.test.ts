import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * A shell-injection test once carried a recursive delete of `~` as its payload. A mutation broke the
 * quoting, a real shell ran it, and it deleted the developer's home directory. No payload, comment or
 * example may hold a recursive delete again: a mutation or a typo can hand any string to a shell.
 */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCANNED = ['src', 'test', 'e2e', 'scripts']
const EXTENSIONS = /\.(ts|mts|cts|js|mjs|cjs|sh|json|html|md)$/
// Built from parts so this file does not match itself.
const RECURSIVE_DELETE = new RegExp(['\\brm', '\\s+(-[a-zA-Z]*[rR]|--recursive)'].join(''))

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(path)
    return EXTENSIONS.test(entry.name) ? [path] : []
  })
}

describe('destructive payloads', () => {
  it('matches the forms it exists to catch', () => {
    expect(RECURSIVE_DELETE.test(['rm', '-rf ~'].join(' '))).toBe(true)
    expect(RECURSIVE_DELETE.test(['rm', '-fr /'].join(' '))).toBe(true)
    expect(RECURSIVE_DELETE.test(['rm', '-R x'].join(' '))).toBe(true)
    expect(RECURSIVE_DELETE.test(['rm', '--recursive x'].join(' '))).toBe(true)
    expect(RECURSIVE_DELETE.test("['rm', '-f', '--', path]")).toBe(false)
    expect(RECURSIVE_DELETE.test('git rm -q --cached a.txt')).toBe(false)
  })

  it('appears in no source, test, spec or script', () => {
    const hits = SCANNED.flatMap((dir) => files(join(ROOT, dir)))
      .flatMap((path) =>
        readFileSync(path, 'utf8')
          .split('\n')
          .flatMap((line, index) => (RECURSIVE_DELETE.test(line) ? [`${relative(ROOT, path)}:${index + 1}`] : [])),
      )
    expect(hits).toEqual([])
  })
})

describe('git from the Vitest directory', () => {
  // A git write that loses its `cwd` must fail here instead of acting on the real checkout.
  it('finds no repository', () => {
    expect(() => execFileSync('/usr/bin/git', ['rev-parse', '--show-toplevel'], { stdio: 'pipe' })).toThrow()
  })
})
