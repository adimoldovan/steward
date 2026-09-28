import { describe, expect, it } from 'vitest'
import { diffTabURL, isDiffTab, parseDiffTab } from '../../../src/shared/diffTab.ts'

describe('the diff tab url', () => {
  it('carries the path and the side, and nothing else', () => {
    expect(parseDiffTab(diffTabURL('src/a.txt', 'staged'))).toEqual({ path: 'src/a.txt', side: 'staged' })
    expect(parseDiffTab(diffTabURL('src/a.txt', 'unstaged'))).toEqual({ path: 'src/a.txt', side: 'unstaged' })
    expect(parseDiffTab(diffTabURL('src/a.txt', 'committed'))).toEqual({ path: 'src/a.txt', side: 'committed' })
  })

  // The two sides of one file are two tabs, so the two urls have to differ.
  it('gives a file’s two sides two different urls', () => {
    expect(diffTabURL('a.txt', 'staged')).not.toBe(diffTabURL('a.txt', 'unstaged'))
  })

  it('is never mistaken for a file tab, whose url is an absolute path', () => {
    expect(isDiffTab('/root/src/a.txt')).toBe(false)
    expect(parseDiffTab('/root/src/a.txt')).toBeNull()
    expect(isDiffTab(diffTabURL('src/a.txt', 'staged'))).toBe(true)
  })

  // `unstaged:` starts with neither `staged:` nor anything else that could shadow it — a naive
  // `includes`/`endsWith` check reads the unstaged url as the staged one.
  it('does not read the unstaged url as staged', () => {
    expect(parseDiffTab(diffTabURL('a.txt', 'unstaged'))?.side).toBe('unstaged')
    expect(parseDiffTab('stewardx-diff:unstaged:staged:a.txt')).toEqual({ path: 'staged:a.txt', side: 'unstaged' })
  })

  it('keeps a path with a colon in it whole', () => {
    expect(parseDiffTab(diffTabURL('weird:name.txt', 'staged'))?.path).toBe('weird:name.txt')
  })

  it('refuses a diff url naming no side and one naming no path', () => {
    expect(parseDiffTab('stewardx-diff:src/a.txt')).toBeNull()
    expect(parseDiffTab('stewardx-diff:staged:')).toBeNull()
  })
})
