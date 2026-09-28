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

describe('parseGitStatus — grouping', () => {
  it('a staged modification is one staged entry', () => {
    const { staged, unstaged } = parseGitStatus(bytes('M  file.swift\0'))
    expect(unstaged).toHaveLength(0)
    expect(staged).toEqual([{ kind: 'modified', path: 'file.swift', originalPath: null, pathIsValid: true }])
  })

  it('an unstaged modification is one unstaged entry', () => {
    const { staged, unstaged } = parseGitStatus(bytes(' M file.swift\0'))
    expect(staged).toHaveLength(0)
    expect(unstaged.map((s) => s.kind)).toEqual(['modified'])
  })

  it('MM lands in both groups', () => {
    const { staged, unstaged } = parseGitStatus(bytes('MM both.swift\0'))
    expect(staged.map((s) => s.path)).toEqual(['both.swift'])
    expect(unstaged.map((s) => s.path)).toEqual(['both.swift'])
  })

  it('untracked (??) is unstaged only, never staged', () => {
    const { staged, unstaged } = parseGitStatus(bytes('?? new.txt\0'))
    expect(staged).toHaveLength(0)
    expect(unstaged).toEqual([{ kind: 'untracked', path: 'new.txt', originalPath: null, pathIsValid: true }])
  })

  it('staged add and delete map to their kinds', () => {
    const { staged, unstaged } = parseGitStatus(bytes('A  added.txt\0D  gone.txt\0'))
    expect(unstaged).toHaveLength(0)
    expect(staged.map((s) => s.kind)).toEqual(['added', 'deleted'])
  })

  it('a type change (T) maps to typeChanged in whichever half reports it', () => {
    const { unstaged } = parseGitStatus(bytes(' T link\0'))
    expect(unstaged.map((s) => s.kind)).toEqual(['typeChanged'])
  })

  it('an untracked directory keeps its trailing slash', () => {
    const { unstaged } = parseGitStatus(bytes('?? newdir/\0'))
    expect(unstaged.map((s) => s.path)).toEqual(['newdir/'])
  })

  it('paths with embedded spaces survive — the path is the rest of the record', () => {
    const { unstaged } = parseGitStatus(bytes(' M my file.swift\0'))
    expect(unstaged[0]?.path).toBe('my file.swift')
  })

  it('empty output yields no entries', () => {
    const { staged, unstaged } = parseGitStatus(bytes(''))
    expect(staged).toHaveLength(0)
    expect(unstaged).toHaveLength(0)
  })

  it('git order is preserved, not resorted', () => {
    const { staged, unstaged } = parseGitStatus(bytes('R  new.txt\0old.txt\0MM sub/keep.txt\0?? fresh.txt\0'))
    expect(staged.map((s) => s.path)).toEqual(['new.txt', 'sub/keep.txt'])
    expect(staged.map((s) => s.kind)).toEqual(['renamed', 'modified'])
    expect(unstaged.map((s) => s.path)).toEqual(['sub/keep.txt', 'fresh.txt'])
    expect(unstaged.map((s) => s.kind)).toEqual(['modified', 'untracked'])
  })
})

describe('parseGitStatus — unmerged', () => {
  it('UU is a single conflicted entry in unstaged only', () => {
    const { staged, unstaged } = parseGitStatus(bytes('UU conflict.swift\0'))
    expect(staged).toHaveLength(0)
    expect(unstaged.map((s) => s.kind)).toEqual(['conflicted'])
  })

  it('DD, AA, and a lone U in either half are each one conflicted entry, never split', () => {
    for (const code of ['DD', 'AA', 'AU', 'UD', 'UA', 'DU']) {
      const { staged, unstaged } = parseGitStatus(bytes(`${code} conflict.swift\0`))
      expect(staged, code).toHaveLength(0)
      expect(unstaged.map((s) => s.kind), code).toEqual(['conflicted'])
    }
  })

  // A too-weak fixture like `MD` would pass both under the real rule (D-half alone makes it
  // unstaged-deleted, not unmerged) and under a broken `x === 'D' || y === 'D'` mutation. `DD`
  // and `AA` specifically probe the *both-equal* clauses the real rule requires.
  it('a single D or A half alone is not unmerged (distinguishes DD/AA from a lone D or A)', () => {
    const deleted = parseGitStatus(bytes(' D file.txt\0'))
    expect(deleted.unstaged.map((s) => s.kind)).toEqual(['deleted'])
    const added = parseGitStatus(bytes('A  file.txt\0'))
    expect(added.staged.map((s) => s.kind)).toEqual(['added'])
  })
})

describe('parseGitStatus — rename/copy', () => {
  it('a rename captures its source as the following token', () => {
    const { staged } = parseGitStatus(bytes('R  new.txt\0old.txt\0'))
    expect(staged).toEqual([{ kind: 'renamed', path: 'new.txt', originalPath: 'old.txt', pathIsValid: true }])
  })

  it('a copy captures its source like a rename', () => {
    const { staged } = parseGitStatus(bytes('C  copy.txt\0source.txt\0'))
    expect(staged).toEqual([{ kind: 'copied', path: 'copy.txt', originalPath: 'source.txt', pathIsValid: true }])
  })

  it('the record after a rename source is not mistaken for another source', () => {
    const { staged, unstaged } = parseGitStatus(bytes('R  new.txt\0old.txt\0?? fresh.txt\0'))
    expect(staged.map((s) => s.path)).toEqual(['new.txt'])
    expect(unstaged.map((s) => s.path)).toEqual(['fresh.txt'])
    expect(unstaged[0]?.kind).toBe('untracked')
  })

  it('a truncated rename with no following token keeps the entry with no originalPath', () => {
    const { staged } = parseGitStatus(bytes('R  new.txt\0'))
    expect(staged.map((s) => s.path)).toEqual(['new.txt'])
    expect(staged[0]?.originalPath).toBeNull()
  })

  it('an invalid-UTF-8 rename source is still consumed and rendered lossily, without affecting the destination', () => {
    const record = Buffer.concat([Buffer.from('R  new.txt\0old', 'utf8'), Buffer.from([0xff]), Buffer.from('.txt\0', 'utf8')])
    const { staged } = parseGitStatus(record)
    expect(staged).toHaveLength(1)
    expect(staged[0]?.path).toBe('new.txt')
    expect(staged[0]?.pathIsValid).toBe(true)
    expect(staged[0]?.originalPath).toBe('old�.txt')
  })
})

describe('parseGitStatus — malformed records', () => {
  it('a record shorter than XY<space>P is dropped silently, without disturbing its neighbors', () => {
    const { staged, unstaged } = parseGitStatus(bytes('M\0 M real.txt\0'))
    expect(staged).toHaveLength(0)
    expect(unstaged.map((s) => s.path)).toEqual(['real.txt'])
  })

  it('a 3-byte record (the boundary) is also dropped', () => {
    const { staged, unstaged } = parseGitStatus(bytes('M  \0 M real.txt\0'))
    // `M  ` is exactly 3 bytes (two codes + separator, zero path bytes) — below the 4-byte floor.
    expect(staged).toHaveLength(0)
    expect(unstaged.map((s) => s.path)).toEqual(['real.txt'])
  })
})

describe('parseGitStatus — UTF-8 validity', () => {
  it('a valid (including non-ASCII) path stays pathIsValid', () => {
    const { unstaged } = parseGitStatus(bytes(' M café.txt\0'))
    expect(unstaged[0]?.path).toBe('café.txt')
    expect(unstaged[0]?.pathIsValid).toBe(true)
  })

  it('a path with an invalid UTF-8 byte is flagged pathIsValid: false with a lossy rendering', () => {
    const record = Buffer.concat([Buffer.from(' M caf', 'utf8'), Buffer.from([0xff]), Buffer.from('.txt\0', 'utf8')])
    const { staged, unstaged } = parseGitStatus(record)
    expect(staged).toHaveLength(0)
    expect(unstaged).toHaveLength(1)
    expect(unstaged[0]?.pathIsValid).toBe(false)
    expect(unstaged[0]?.path).toBe('caf�.txt')
    expect(unstaged[0]?.kind).toBe('modified')
  })
})

describe('parseGitStatus — branch header', () => {
  it('the header record is skipped as a file record; the records around it parse normally', () => {
    const { staged, unstaged } = parseGitStatus(bytes('## main...origin/main [ahead 2]\0 M file.swift\0'))
    expect(staged).toHaveLength(0)
    expect(unstaged.map((s) => s.path)).toEqual(['file.swift'])
  })

  it('a branch with an upstream names everything before "..."', () => {
    expect(parseGitStatus(bytes('## main...origin/main [ahead 2]\0')).branch).toEqual({ type: 'named', name: 'main' })
  })

  it('a branch with no upstream is the whole remainder', () => {
    expect(parseGitStatus(bytes('## feature\0')).branch).toEqual({ type: 'named', name: 'feature' })
  })

  it('slashes in a branch name survive', () => {
    expect(parseGitStatus(bytes('## feature/foo...origin/feature/foo\0')).branch).toEqual({
      type: 'named',
      name: 'feature/foo',
    })
  })

  it('an unborn branch still names the branch HEAD points at', () => {
    expect(parseGitStatus(bytes('## No commits yet on main\0')).branch).toEqual({ type: 'named', name: 'main' })
  })

  it('an unborn branch with an upstream still resolves to just the name', () => {
    expect(parseGitStatus(bytes('## No commits yet on main...origin/main [gone]\0')).branch).toEqual({
      type: 'named',
      name: 'main',
    })
  })

  it('a detached HEAD is reported as detached', () => {
    expect(parseGitStatus(bytes('## HEAD (no branch)\0')).branch).toEqual({ type: 'detached' })
  })

  it('no header (plain status, or empty output) is unknown', () => {
    expect(parseGitStatus(bytes(' M file.swift\0')).branch).toEqual({ type: 'unknown' })
    expect(parseGitStatus(bytes('')).branch).toEqual({ type: 'unknown' })
  })

  it('a record starting with a single "#" (not "##") is a real record, not a header', () => {
    // Git never emits `#` as a status code, so this is adversarial: it isolates the "both bytes
    // must be #" rule from a weaker "starts with #" check, which would wrongly swallow this row
    // (both halves are non-space/non-"?", so it must land in both groups).
    const { staged, unstaged } = parseGitStatus(bytes('#M some.txt\0'))
    expect(staged.map((s) => s.path)).toEqual(['some.txt'])
    expect(unstaged.map((s) => s.path)).toEqual(['some.txt'])
  })

  it('a `##`-prefixed record with no following space is not read as a real header', () => {
    // `##nospace` still trips the two-hash skip (so it never becomes a bogus file entry), but
    // it does not match the `## ` (with space) the branch parser requires.
    const { staged, unstaged, branch } = parseGitStatus(bytes('##nospace\0 M file.swift\0'))
    expect(staged).toHaveLength(0)
    expect(unstaged.map((s) => s.path)).toEqual(['file.swift'])
    expect(branch).toEqual({ type: 'unknown' })
  })
})

describe('parseGitStatus — ahead/behind counts', () => {
  it('ahead alone', () => {
    expect(parseGitStatus(bytes('## main...origin/main [ahead 2]\0')).aheadCount).toBe(2)
  })

  it('ahead reads only its own figure when both are present, multi-digit', () => {
    const result = parseGitStatus(bytes('## main...origin/main [ahead 12, behind 3]\0'))
    expect(result.aheadCount).toBe(12)
    expect(result.behindCount).toBe(3)
  })

  it('behind alone', () => {
    const result = parseGitStatus(bytes('## main...origin/main [behind 3]\0'))
    expect(result.aheadCount).toBe(0)
    expect(result.behindCount).toBe(3)
  })

  it('level with an upstream (no bracket) is 0/0', () => {
    const result = parseGitStatus(bytes('## main...origin/main\0'))
    expect(result.aheadCount).toBe(0)
    expect(result.behindCount).toBe(0)
  })

  it('no upstream is 0/0', () => {
    const result = parseGitStatus(bytes('## feature\0'))
    expect(result.aheadCount).toBe(0)
    expect(result.behindCount).toBe(0)
  })

  it('a branch literally named "ahead" cannot fake the ahead count', () => {
    expect(parseGitStatus(bytes('## ahead...origin/ahead [ahead 2]\0')).aheadCount).toBe(2)
  })

  it('a branch literally named "behind" cannot fake the behind count, even carrying its own "behind" text', () => {
    expect(parseGitStatus(bytes('## behind...origin/behind [behind 3]\0')).behindCount).toBe(3)
    expect(
      parseGitStatus(bytes('## behind...origin/behind [ahead 2, behind 3]\0')).behindCount,
    ).toBe(3)
  })
})

describe('parseGitStatus — upstream split', () => {
  // A real branch name can never contain "...": git forbids consecutive dots in a single ref.
  // So proving "split at the first ... " over "split at the last ..." needs a second "..." on
  // the *upstream* side of the header — synthetic, not something real git would emit, but it's
  // the only fixture shape that can tell `indexOf` and `lastIndexOf` apart.
  it('splits the branch name at the first "..." even when a second one follows', () => {
    expect(parseGitStatus(bytes('## a...b...c [ahead 1]\0')).branch).toEqual({ type: 'named', name: 'a' })
  })
})

describe('parseGitStatus — unknown status code fallback', () => {
  // Git does not currently emit "S", but the parser's own comment says an unrecognized code must
  // still show up as modified rather than being dropped or silently mis-typed.
  it('an unrecognized staged code falls back to modified', () => {
    const { staged } = parseGitStatus(bytes('S  submodule.txt\0'))
    expect(staged.map((s) => s.kind)).toEqual(['modified'])
  })

  it('an unrecognized unstaged code falls back to modified', () => {
    const { unstaged } = parseGitStatus(bytes(' S submodule.txt\0'))
    expect(unstaged.map((s) => s.kind)).toEqual(['modified'])
  })
})

const validFile: GitFileStatus = { kind: 'modified', path: 'sub/file.txt', originalPath: null, pathIsValid: true }
const invalidFile: GitFileStatus = { ...validFile, pathIsValid: false }
const deletedFile: GitFileStatus = { ...validFile, kind: 'deleted' }
const untrackedDir: GitFileStatus = { kind: 'untracked', path: 'sub/newdir/', originalPath: null, pathIsValid: true }
const rootFile: GitFileStatus = { kind: 'modified', path: 'file.txt', originalPath: null, pathIsValid: true }

describe('isDiffViewable', () => {
  it('is true for an ordinary valid, non-directory entry', () => {
    expect(isDiffViewable(validFile)).toBe(true)
  })

  it('is false for a non-UTF-8 path', () => {
    expect(isDiffViewable(invalidFile)).toBe(false)
  })

  it('is false for an untracked-directory (trailing-slash) entry', () => {
    expect(isDiffViewable(untrackedDir)).toBe(false)
  })

  it('is true for a deleted file — its diff still renders the deletion', () => {
    expect(isDiffViewable(deletedFile)).toBe(true)
  })
})

describe('isOpenable', () => {
  it('is true for an ordinary valid, non-directory, non-deleted entry', () => {
    expect(isOpenable(validFile)).toBe(true)
  })

  it('is false for a deleted file even though its diff is viewable', () => {
    expect(isOpenable(deletedFile)).toBe(false)
  })

  it('is false for a non-UTF-8 path', () => {
    expect(isOpenable(invalidFile)).toBe(false)
  })

  it('is false for an untracked-directory entry', () => {
    expect(isOpenable(untrackedDir)).toBe(false)
  })
})

describe('displayName', () => {
  it('is the last path component for a nested file', () => {
    expect(displayName(validFile)).toBe('file.txt')
  })

  it('is the whole path for a root-level file', () => {
    expect(displayName(rootFile)).toBe('file.txt')
  })

  it('trims the trailing slash of an untracked-directory entry before taking the last component', () => {
    expect(displayName(untrackedDir)).toBe('newdir')
  })
})

describe('directory', () => {
  it('is the parent path for a nested file', () => {
    expect(directory(validFile)).toBe('sub')
  })

  it('is null at the repo root', () => {
    expect(directory(rootFile)).toBeNull()
  })

  it('trims the trailing slash of an untracked-directory entry before taking the parent', () => {
    expect(directory(untrackedDir)).toBe('sub')
  })

  it('is the parent path two levels deep', () => {
    const nested: GitFileStatus = { ...validFile, path: 'a/b/c.txt' }
    expect(directory(nested)).toBe('a/b')
  })
})

describe('absolutePath', () => {
  it('joins the repository root and the repo-relative path', () => {
    expect(absolutePath(validFile, '/Users/adi/code/repo')).toBe('/Users/adi/code/repo/sub/file.txt')
  })

  it('joins a root-level file directly under the root', () => {
    expect(absolutePath(rootFile, '/Users/adi/code/repo')).toBe('/Users/adi/code/repo/file.txt')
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
