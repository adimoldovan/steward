import { describe, expect, it } from 'vitest'
import { diffTabURL, isDiffTab, parseDiffTab } from '../../../src/shared/diffTab.ts'

describe('the diff tab url', () => {
  it('carries the path and the side, and nothing else (ruling P4-R14)', () => {
    expect(parseDiffTab(diffTabURL('src/a.txt', true))).toEqual({ path: 'src/a.txt', staged: true })
    expect(parseDiffTab(diffTabURL('src/a.txt', false))).toEqual({ path: 'src/a.txt', staged: false })
  })

  // The two sides of one file are two tabs, so the two urls have to differ (survey-diff §8).
  it('gives a file’s two sides two different urls', () => {
    expect(diffTabURL('a.txt', true)).not.toBe(diffTabURL('a.txt', false))
  })

  it('is never mistaken for a file tab, whose url is an absolute path', () => {
    expect(isDiffTab('/root/src/a.txt')).toBe(false)
    expect(parseDiffTab('/root/src/a.txt')).toBeNull()
    expect(isDiffTab(diffTabURL('src/a.txt', true))).toBe(true)
  })

  // `unstaged:` starts with neither `staged:` nor anything else that could shadow it — a naive
  // `includes`/`endsWith` check reads the unstaged url as the staged one.
  it('does not read the unstaged url as staged', () => {
    expect(parseDiffTab(diffTabURL('a.txt', false))?.staged).toBe(false)
    expect(parseDiffTab('stewardx-diff:unstaged:staged:a.txt')).toEqual({ path: 'staged:a.txt', staged: false })
  })

  it('keeps a path with a colon in it whole', () => {
    expect(parseDiffTab(diffTabURL('weird:name.txt', true))?.path).toBe('weird:name.txt')
  })

  it('refuses a diff url naming no side and one naming no path', () => {
    expect(parseDiffTab('stewardx-diff:src/a.txt')).toBeNull()
    expect(parseDiffTab('stewardx-diff:staged:')).toBeNull()
  })
})
