import { describe, expect, it } from 'vitest'
import { isEmpty, results, type PaletteFileMatch } from '../../src/shared/commandPalette.ts'
import type { WorkspaceCommand } from '../../src/shared/workspace.ts'

const command = (name: string, body: string): WorkspaceCommand => ({ name, command: body, shortcut: null })
const file = (relativePath: string): PaletteFileMatch => ({ path: `/repo/${relativePath}`, relativePath })

const build = command('build', 'make build')
const test = command('test', 'swift test')
const deploy = command('deploy', './scripts/build-and-ship.sh')

describe('results', () => {
  it('returns every command and no files for an empty query', () => {
    const r = results('', [build, test], [file('Main.swift')])
    expect(r.commands).toEqual([build, test])
    expect(r.files).toEqual([])
  })

  it('treats a whitespace-only query as empty', () => {
    const r = results('   ', [build], [file('Main.swift')])
    expect(r.commands).toEqual([build])
    expect(r.files).toEqual([])
  })

  it('matches a command by name, case-insensitively', () => {
    const r = results('BUI', [build, test], [])
    expect(r.commands).toEqual([build])
  })

  it('matches a command by its body when the name has no hit', () => {
    const r = results('swift', [build, test], [])
    expect(r.commands).toEqual([test])
  })

  it('ranks a name match above a body-only match', () => {
    const r = results('build', [deploy, build], [])
    expect(r.commands).toEqual([build, deploy])
  })

  it('matches files by name and by a directory segment of the path', () => {
    const r = results('main', [], [file('Sources/Main.swift'), file('Tests/HelperTests.swift'), file('main/notes.txt')])
    expect(r.files.map((f) => f.relativePath)).toEqual(['Sources/Main.swift', 'main/notes.txt'])
  })

  it('ranks a filename match above a directory-only match', () => {
    const r = results('main', [], [file('main/other.txt'), file('Sources/main.swift')])
    expect(r.files.map((f) => f.relativePath)).toEqual(['Sources/main.swift', 'main/other.txt'])
  })

  it('ranks an earlier (prefix) match above a later substring match', () => {
    const alpha = command('test-all', 'x') // "test" at offset 0
    const beta = command('run-test', 'y') // "test" at offset 4
    const r = results('test', [beta, alpha], [])
    expect(r.commands).toEqual([alpha, beta])
  })

  it('breaks equal-score file ties in natural, numeric-aware order', () => {
    const r = results('file', [], [file('dir/file10.txt'), file('dir/file2.txt'), file('dir/file1.txt')])
    expect(r.files.map((f) => f.relativePath)).toEqual(['dir/file1.txt', 'dir/file2.txt', 'dir/file10.txt'])
  })

  it('matches a query with a path separator against the relative path', () => {
    const r = results('sources/main', [], [file('Sources/Main.swift'), file('Tests/Main.swift')])
    expect(r.files.map((f) => f.relativePath)).toEqual(['Sources/Main.swift'])
  })

  it('caps file results at fileLimit', () => {
    const many = Array.from({ length: 10 }, (_, i) => file(`dir/file${i}.txt`))
    const r = results('file', [], many, 3)
    expect(r.files.length).toBe(3)
  })

  // Not in the Swift suite (its literal `fileLimit` test only checks `.count`, which can't tell
  // sort-then-truncate from truncate-then-sort since its fixture is already rank-ordered). Input
  // order deliberately puts worse-ranked (body-tier) files ahead of better-ranked (name-tier)
  // ones, so keeping the wrong 3 is observable.
  it('keeps the best-ranked files, not an arbitrary prefix, when capped', () => {
    const r = results(
      'file',
      [],
      [file('zzz-file0.txt'), file('file1.txt'), file('zzz-file2.txt'), file('file3.txt'), file('zzz-file4.txt')],
      3,
    )
    expect(r.files.map((f) => f.relativePath)).toEqual(['file1.txt', 'file3.txt', 'zzz-file0.txt'])
  })

  it('is empty when nothing matches', () => {
    const r = results('zzz', [build], [file('Main.swift')])
    expect(isEmpty(r)).toBe(true)
  })
})
