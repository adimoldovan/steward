import { describe, expect, it } from 'vitest'
import {
  absolutePath,
  directory,
  displayName,
  isDiffViewable,
  isOpenable,
  parseGitStatus,
  parseNameStatus,
  type GitFileStatus,
} from '../../../src/shared/gitStatus.ts'

/** UTF-8 encode a `-z` fixture string built with literal `\0`s, matching the Swift tests' shape. */
function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/** `[kind, path]` per entry, for a compact expectation. */
function rows(entries: readonly GitFileStatus[]): string[][] {
  return entries.map((s) => [s.kind, s.path])
}

describe('parseGitStatus — grouping', () => {
  it.each([
    ['a staged modification', 'M  f.txt\0', [['modified', 'f.txt']], []],
    ['an unstaged modification', ' M f.txt\0', [], [['modified', 'f.txt']]],
    ['MM, in both groups', 'MM f.txt\0', [['modified', 'f.txt']], [['modified', 'f.txt']]],
    ['untracked, unstaged only', '?? f.txt\0', [], [['untracked', 'f.txt']]],
    ['staged add and delete', 'A  a.txt\0D  d.txt\0', [['added', 'a.txt'], ['deleted', 'd.txt']], []],
    ['a type change', ' T link\0', [], [['typeChanged', 'link']]],
    ['an untracked directory, keeping its slash', '?? newdir/\0', [], [['untracked', 'newdir/']]],
    ['a path with spaces, the rest of the record', ' M my file.txt\0', [], [['modified', 'my file.txt']]],
    ['an unknown code, as modified', 'S  s.txt\0 S s.txt\0', [['modified', 's.txt']], [['modified', 's.txt']]],
    // `#M` isolates the "both bytes are #" header rule from a weaker "starts with #".
    ['a record starting with a single "#"', '#M some.txt\0', [['modified', 'some.txt']], [['modified', 'some.txt']]],
    // `M  ` is two codes and a separator with no path byte: below the 4-byte floor.
    ['a 3-byte record, dropped', 'M  \0 M real.txt\0', [], [['modified', 'real.txt']]],
    ['records in git order, not resorted', 'R  new.txt\0old.txt\0MM sub/keep.txt\0?? fresh.txt\0',
      [['renamed', 'new.txt'], ['modified', 'sub/keep.txt']],
      [['modified', 'sub/keep.txt'], ['untracked', 'fresh.txt']]],
  ])('%s', (_name, output, staged, unstaged) => {
    const result = parseGitStatus(bytes(output))
    expect(rows(result.staged)).toEqual(staged)
    expect(rows(result.unstaged)).toEqual(unstaged)
  })

  it('fills every field of an entry', () => {
    expect(parseGitStatus(bytes('?? new.txt\0')).unstaged).toEqual([
      { kind: 'untracked', path: 'new.txt', originalPath: null, pathIsValid: true },
    ])
  })
})

describe('parseGitStatus — unmerged', () => {
  it.each(['UU', 'DD', 'AA', 'AU', 'UD', 'UA', 'DU'])('%s is one conflicted entry in unstaged only', (code) => {
    const { staged, unstaged } = parseGitStatus(bytes(`${code} c.txt\0`))
    expect(staged).toHaveLength(0)
    expect(rows(unstaged)).toEqual([['conflicted', 'c.txt']])
  })

  // `MD` would pass both the real rule and a broken `x === 'D' || y === 'D'`; a lone half does not.
  it('a single D or A half alone is not unmerged', () => {
    expect(rows(parseGitStatus(bytes(' D f.txt\0')).unstaged)).toEqual([['deleted', 'f.txt']])
    expect(rows(parseGitStatus(bytes('A  f.txt\0')).staged)).toEqual([['added', 'f.txt']])
  })
})

describe('parseGitStatus — rename/copy', () => {
  it.each([
    ['renamed', 'R  new.txt\0old.txt\0', 'new.txt', 'old.txt'],
    ['copied', 'C  new.txt\0old.txt\0', 'new.txt', 'old.txt'],
    ['renamed', 'R  new.txt\0', 'new.txt', null],
  ] as const)('%s: %j captures the source from the following token', (kind, output, path, originalPath) => {
    expect(parseGitStatus(bytes(output)).staged).toEqual([{ kind, path, originalPath, pathIsValid: true }])
  })

  it('an invalid-UTF-8 rename source is still consumed and rendered lossily, without affecting the destination', () => {
    const record = Buffer.concat([Buffer.from('R  new.txt\0old', 'utf8'), Buffer.from([0xff]), Buffer.from('.txt\0', 'utf8')])
    expect(parseGitStatus(record).staged).toEqual([{ kind: 'renamed', path: 'new.txt', originalPath: 'old�.txt', pathIsValid: true }])
  })
})

describe('parseGitStatus — UTF-8 validity', () => {
  it('a valid (including non-ASCII) path stays pathIsValid', () => {
    expect(parseGitStatus(bytes(' M café.txt\0')).unstaged[0]).toMatchObject({ path: 'café.txt', pathIsValid: true })
  })

  it('a path with an invalid UTF-8 byte is flagged pathIsValid: false with a lossy rendering', () => {
    const record = Buffer.concat([Buffer.from(' M caf', 'utf8'), Buffer.from([0xff]), Buffer.from('.txt\0', 'utf8')])
    expect(parseGitStatus(record).unstaged).toEqual([{ kind: 'modified', path: 'caf�.txt', originalPath: null, pathIsValid: false }])
  })
})

describe('parseGitStatus — branch header', () => {
  it.each([
    ['## main...origin/main [ahead 2]\0 M f.txt\0', { type: 'named', name: 'main' }],
    ['## feature\0', { type: 'named', name: 'feature' }],
    ['## No commits yet on main\0', { type: 'named', name: 'main' }],
    ['## No commits yet on main...origin/main [gone]\0', { type: 'named', name: 'main' }],
    ['## HEAD (no branch)\0', { type: 'detached' }],
    // Git forbids "..." in a ref, so only a synthetic upstream can tell first from last "...".
    ['## a...b...c [ahead 1]\0', { type: 'named', name: 'a' }],
    [' M f.txt\0', { type: 'unknown' }],
    ['', { type: 'unknown' }],
    // Skipped as a file record by the two-hash rule, but not a header without the space.
    ['##nospace\0 M f.txt\0', { type: 'unknown' }],
  ])('%j', (output, branch) => {
    const result = parseGitStatus(bytes(output))
    expect(result.branch).toEqual(branch)
    expect(result.staged).toEqual([])
    expect(rows(result.unstaged)).toEqual(output.includes(' M f.txt') ? [['modified', 'f.txt']] : [])
  })
})

describe('parseGitStatus — ahead/behind counts', () => {
  it.each([
    ['## main...origin/main [ahead 2]\0', 2, 0],
    ['## main...origin/main [ahead 12, behind 3]\0', 12, 3],
    ['## main...origin/main [behind 3]\0', 0, 3],
    ['## main...origin/main\0', 0, 0],
    // A branch named "ahead" or "behind" cannot fake a count.
    ['## ahead...origin/ahead [ahead 2]\0', 2, 0],
    ['## behind...origin/behind [behind 3]\0', 0, 3],
    ['## behind...origin/behind [ahead 2, behind 3]\0', 2, 3],
  ])('%j', (output, aheadCount, behindCount) => {
    expect(parseGitStatus(bytes(output))).toMatchObject({ aheadCount, behindCount })
  })
})

const validFile: GitFileStatus = { kind: 'modified', path: 'sub/file.txt', originalPath: null, pathIsValid: true }
const invalidFile: GitFileStatus = { ...validFile, pathIsValid: false }
const deletedFile: GitFileStatus = { ...validFile, kind: 'deleted' }
const untrackedDir: GitFileStatus = { kind: 'untracked', path: 'sub/newdir/', originalPath: null, pathIsValid: true }
const rootFile: GitFileStatus = { kind: 'modified', path: 'file.txt', originalPath: null, pathIsValid: true }

describe('isDiffViewable', () => {
  it.each([
    ['is true for an ordinary valid, non-directory entry', validFile, true],
    ['is false for a non-UTF-8 path', invalidFile, false],
    ['is false for an untracked-directory (trailing-slash) entry', untrackedDir, false],
    ['is true for a deleted file — its diff still renders the deletion', deletedFile, true],
  ])('%s', (_name, file, expected) => {
    expect(isDiffViewable(file)).toBe(expected)
  })
})

describe('isOpenable', () => {
  it.each([
    ['is true for an ordinary valid, non-directory, non-deleted entry', validFile, true],
    ['is false for a deleted file even though its diff is viewable', deletedFile, false],
    ['is false for a non-UTF-8 path', invalidFile, false],
  ])('%s', (_name, file, expected) => {
    expect(isOpenable(file)).toBe(expected)
  })
})

describe('displayName', () => {
  it.each([
    ['is the last path component for a nested file', validFile, 'file.txt'],
    ['is the whole path for a root-level file', rootFile, 'file.txt'],
    ['trims the trailing slash of an untracked-directory entry before taking the last component', untrackedDir, 'newdir'],
  ])('%s', (_name, file, expected) => {
    expect(displayName(file)).toBe(expected)
  })
})

describe('directory', () => {
  it.each([
    ['is the parent path for a nested file', validFile, 'sub'],
    ['is null at the repo root', rootFile, null],
    ['trims the trailing slash of an untracked-directory entry before taking the parent', untrackedDir, 'sub'],
  ])('%s', (_name, file, expected) => {
    expect(directory(file)).toBe(expected)
  })
})

describe('absolutePath', () => {
  it('joins the repository root and the repo-relative path', () => {
    expect(absolutePath(validFile, '/Users/me/code/repo')).toBe('/Users/me/code/repo/sub/file.txt')
  })
})

describe('parseNameStatus', () => {
  it('reads each kind, and a rename or copy as source then destination', () => {
    const output = bytes('M\0a.txt\0A\0b.txt\0D\0c.txt\0T\0d.txt\0R087\0old.txt\0new.txt\0C100\0src.txt\0copy.txt\0')
    expect(parseNameStatus(output)).toEqual([
      { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true },
      { kind: 'added', path: 'b.txt', originalPath: null, pathIsValid: true },
      { kind: 'deleted', path: 'c.txt', originalPath: null, pathIsValid: true },
      { kind: 'typeChanged', path: 'd.txt', originalPath: null, pathIsValid: true },
      { kind: 'renamed', path: 'new.txt', originalPath: 'old.txt', pathIsValid: true },
      { kind: 'copied', path: 'copy.txt', originalPath: 'src.txt', pathIsValid: true },
    ])
  })

  it('flags a path that is not valid UTF-8', () => {
    const output = new Uint8Array([0x4d, 0, 0x61, 0xff, 0x2e, 0x74, 0])
    expect(parseNameStatus(output)).toEqual([{ kind: 'modified', path: 'a�.t', originalPath: null, pathIsValid: false }])
  })

  // A record cut short keeps what came before it and invents nothing after.
  it('drops a truncated last record', () => {
    expect(parseNameStatus(bytes('M\0a.txt\0R100\0old.txt\0'))).toEqual([
      { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true },
    ])
    expect(parseNameStatus(bytes('M\0a.txt\0A\0'))).toHaveLength(1)
  })
})
