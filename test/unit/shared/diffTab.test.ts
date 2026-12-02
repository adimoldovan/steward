import { describe, expect, it } from 'vitest'
import { commitDiffTabURL, diffSourceKey, diffTabURL, isDiffTab, parseDiffTab } from '../../../src/shared/diffTab.ts'

describe('the diff tab url', () => {
  it('carries the path and the side, and nothing else', () => {
    expect(parseDiffTab(diffTabURL('src/a.txt', 'staged'))).toEqual({ path: 'src/a.txt', side: 'staged' })
    expect(parseDiffTab(diffTabURL('src/a.txt', 'unstaged'))).toEqual({ path: 'src/a.txt', side: 'unstaged' })
  })

  it('is never mistaken for a file tab, whose url is an absolute path', () => {
    expect(isDiffTab('/root/src/a.txt')).toBe(false)
    expect(parseDiffTab('/root/src/a.txt')).toBeNull()
    expect(isDiffTab(diffTabURL('src/a.txt', 'staged'))).toBe(true)
  })

  it('keeps a path with a colon in it whole, even one that names the other side', () => {
    expect(parseDiffTab(diffTabURL('weird:name.txt', 'staged'))?.path).toBe('weird:name.txt')
    expect(parseDiffTab(diffTabURL('staged:a.txt', 'unstaged'))).toEqual({ path: 'staged:a.txt', side: 'unstaged' })
  })

  it('refuses a diff url naming no side and one naming no path', () => {
    expect(parseDiffTab('steward-diff:src/a.txt')).toBeNull()
    expect(parseDiffTab('steward-diff:staged:')).toBeNull()
  })
})

describe('the commit diff tab url', () => {
  const hash = 'b'.repeat(40)

  it('round-trips a path with a space', () => {
    expect(parseDiffTab(commitDiffTabURL(hash, 'src/a b.ts'))).toEqual({ path: 'src/a b.ts', side: 'commit', commit: hash })
  })

  it('rejects a commit that is not a hash', () => {
    expect(parseDiffTab('steward-diff:commit:HEAD:a.ts')).toBeNull()
    expect(parseDiffTab(`steward-diff:commit:${hash}:`)).toBeNull()
  })

  it('keys two commits of one file apart', () => {
    const other = 'c'.repeat(40)
    const a = parseDiffTab(commitDiffTabURL(hash, 'a.ts'))!
    const b = parseDiffTab(commitDiffTabURL(other, 'a.ts'))!
    expect(diffSourceKey(a)).not.toBe(diffSourceKey(b))
    expect(diffSourceKey({ path: 'a.ts', side: 'staged' })).toBe('staged')
  })
})
