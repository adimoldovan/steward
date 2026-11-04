import { describe, expect, it } from 'vitest'
import { isEmpty, results, workspaceResults, type PaletteFileMatch } from '../../../src/shared/commandPalette.ts'
import type { WorkspaceCommand } from '../../../src/shared/workspace.ts'

const command = (name: string, body: string): WorkspaceCommand => ({ name, command: body, shortcut: null })
const file = (relativePath: string): PaletteFileMatch => ({ path: `/repo/${relativePath}`, relativePath })

const build = command('build', 'make build')
const test = command('test', 'swift test')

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
    // A late name-tier hit (offset 4) against an offset-0 body-tier hit: only the body penalty,
    // not raw offset order, can put the name match first.
    const runBuild = command('run-build', 'x') // name hit at offset 4
    const deployBody = command('deploy', 'build-and-ship.sh') // body hit at offset 0
    const r = results('build', [deployBody, runBuild], [])
    expect(r.commands).toEqual([runBuild, deployBody])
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

  // The `ranks` tie-break is shared by commands and files, but only the file side had a test.
  it('breaks equal-score command ties in natural, numeric-aware order', () => {
    const build10 = command('build10', 'x')
    const build2 = command('build2', 'x')
    const build1 = command('build1', 'x')
    const r = results('build', [build10, build2, build1], [])
    expect(r.commands).toEqual([build1, build2, build10])
  })

  // `sensitivity: 'accent'` was chosen specifically so accents stay significant; nothing pinned
  // that choice. Under `'base'` these two compare equal and a stable sort would leave them in
  // input order — reversed from the correct, accent-aware order asserted here.
  it('does not fold accents in the natural tie-break', () => {
    const r = results('file', [], [file('file-é.txt'), file('file-e.txt')])
    expect(r.files.map((f) => f.relativePath)).toEqual(['file-e.txt', 'file-é.txt'])
  })

  // `fileName`'s last-segment extraction was untested past one directory level: every other
  // fixture in this suite is at most one directory deep, so `indexOf`/`lastIndexOf` agree on it.
  it('extracts the filename from a path more than one directory deep', () => {
    const r = results('sources', [], [file('a/sources/notes.txt'), file('x/sources.txt')])
    expect(r.files.map((f) => f.relativePath)).toEqual(['x/sources.txt', 'a/sources/notes.txt'])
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

  // A `.count` check alone cannot tell sort-then-truncate from truncate-then-sort. All five files
  // here are top-level, so all are name-tier;
  // what separates them is match offset (0 vs 4), and input order is deliberately not rank order,
  // so keeping the wrong 3 is observable.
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

  // The one existing isEmpty call had both arrays empty, so `&&` vs `||` never mattered. An
  // empty-query palette always has commands and no files — the single most common state this
  // predicate is asked about — so both mixed cases need to read as non-empty.
  it('is not empty when only one side has matches', () => {
    expect(isEmpty(results('', [build], []))).toBe(false)
    expect(isEmpty(results('main', [], [file('Main.swift')]))).toBe(false)
  })
})

describe('workspaceResults', () => {
  const row = (name: string, detail: string) => ({ id: name, name, detail })
  const api = row('api', '/code/api')
  const web = row('web', '/code/web')
  const fix = row('fix-login', 'web')

  it('keeps every workspace in input order for an empty query', () => {
    expect(workspaceResults(' ', [web, api, fix])).toEqual([web, api, fix])
  })

  it('ranks a name match above a detail-only match, and drops a miss', () => {
    expect(workspaceResults('WEB', [fix, api, web])).toEqual([web, fix])
  })

  it('breaks a tie in natural order, inside the detail tier too', () => {
    const wt10 = row('wt10', 'web')
    const wt9 = row('wt9', 'web')
    expect(workspaceResults('web', [wt10, wt9])).toEqual([wt9, wt10])
  })

  it('ranks an earlier name match first', () => {
    const later = row('login-fix', 'x')
    expect(workspaceResults('fix', [later, fix])).toEqual([fix, later])
  })
})
