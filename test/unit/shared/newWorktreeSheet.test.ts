import { describe, expect, it } from 'vitest'
import {
  canUseWorktreeName,
  filterIssues,
  newWorktreeTabs,
  nextSuggestedWorktreeName,
  promptNameAfterFileLoad,
  resolvePullRequest,
  showsIssueTab,
  unaddedWorktrees,
  usedWorktreeNamesForRepo,
  worktreeNameLabel,
} from '../../../src/shared/newWorktreeSheet.ts'
import type { ExistingWorktreesResult } from '../../../src/shared/gitWorktree.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'steward', path: '~/code/steward', ...overrides })
}

describe('worktreeNameLabel and canUseWorktreeName', () => {
  // `null` used names means the taken set has not loaded: format validity alone decides.
  it.each([
    ['', null, null, 'Enter a name.'],
    ['   ', null, null, 'Enter a name.'],
    ['has space', null, null, 'Not a valid branch/folder name.'],
    ['main', null, 'main', 'Enter a new name.'],
    [' main ', new Set(['main']), 'main', 'Enter a new name.'],
    ['taken', new Set(['taken']), null, 'That name is already taken.'],
    ['fresh', new Set(['other']), null, 'Available.'],
    ['anything-valid', null, null, 'Available.'],
  ])('%j (used %j, current %j) reads %j, and only Available. enables Create', (name, used, current, label) => {
    expect(worktreeNameLabel(name, used, current)).toBe(label)
    expect(canUseWorktreeName(name, used, current)).toBe(label === 'Available.')
  })
})

describe('nextSuggestedWorktreeName', () => {
  it.each([
    ['the current field value', new Set<string>(), ' aurora '],
    ['a used name', new Set(['aurora']), ''],
  ])('never suggests %s', (_case, used, current) => {
    expect(nextSuggestedWorktreeName(used, current, ['aurora', 'basalt'], () => 0)).toBe('basalt')
  })
})

describe('promptNameAfterFileLoad', () => {
  // A file-derived name is stored as a take-over (`auto` empty), so the next keystroke's change
  // handler does not re-derive over it. Without signal in the file name, it derives from the text.
  it.each([
    ['fix-onboarding.md', 'irrelevant contents', { name: 'fix-onboarding', auto: '' }],
    ['prompt-3.md', 'Refactor the session store', { name: 'refactor-the-session-store', auto: 'refactor-the-session-store' }],
    ['prompt.md', '   ', { name: '', auto: '' }],
  ])('%s with %j gives %j', (fileName, contents, expected) => {
    expect(promptNameAfterFileLoad(fileName, contents)).toEqual(expected)
  })
})

describe('unaddedWorktrees', () => {
  const listing: ExistingWorktreesResult = {
    type: 'worktrees',
    worktrees: [
      { path: '/repo-worktrees/one', branch: 'one' },
      { path: '/repo-worktrees/two', branch: null },
    ],
  }

  it('an unavailable listing passes straight through, message intact', () => {
    const unavailable: ExistingWorktreesResult = { type: 'unavailable', message: 'git could not answer' }
    expect(unaddedWorktrees(unavailable, [], '/home/me', (path) => path)).toEqual(unavailable)
  })

  // An archived workspace comes back through the archive modal, not the Existing tab.
  it('drops the row an archived workspace resolves to, and keeps the rest', () => {
    const archived = workspace({ path: '~/code/one', archivedAt: 1700000000000 })
    const resolve = (path: string): string => (path === '/home/me/code/one' ? '/repo-worktrees/one' : path)
    const result = unaddedWorktrees(listing, [archived], '/home/me', resolve)
    expect(result).toEqual({ type: 'worktrees', worktrees: [{ path: '/repo-worktrees/two', branch: null }] })
  })
})

describe('usedWorktreeNamesForRepo', () => {
  const parent = workspace({ id: 'p' })
  const children = [workspace({ id: 'c1', name: 'ember', parentID: 'p' })]

  it.each([
    [null, '/code/steward-worktrees'],
    ['/shared/worktrees', '/shared/worktrees/steward'],
  ])('unions live children, local branches and the container (folder %j reads %s), deduplicated', async (folder, container) => {
    const used = await usedWorktreeNamesForRepo(
      parent,
      children,
      '/code/steward',
      folder,
      async () => new Set(['ember', 'cobalt']),
      async (path) => (path === container ? ['cobalt', 'left-behind'] : []),
    )
    expect([...used].sort()).toEqual(['cobalt', 'ember', 'left-behind'])
  })
})

describe('the source tabs', () => {
  it('keeps the Issue tab on a plain worktree only for a Fizzy source, and never with the Issues pane off', () => {
    expect(showsIssueTab(true, false, 'github')).toBe(true)
    expect(showsIssueTab(true, false, 'fizzy')).toBe(true)
    expect(showsIssueTab(true, true, 'github')).toBe(false)
    expect(showsIssueTab(true, true, 'fizzy')).toBe(true)
    expect(showsIssueTab(false, false, 'github')).toBe(false)
    expect(showsIssueTab(false, true, 'fizzy')).toBe(false)
  })

  it('lists the tabs in the Swift picker order, with no Existing or Pull Request tab for a plain worktree', () => {
    expect(newWorktreeTabs(false, true, true)).toEqual(['blank', 'existing', 'issue', 'pullRequest', 'prompt', 'linear'])
    expect(newWorktreeTabs(false, false, false)).toEqual(['blank', 'existing', 'prompt', 'linear'])
    expect(newWorktreeTabs(true, true, true)).toEqual(['blank', 'issue', 'prompt', 'linear'])
  })
})

describe('filterIssues', () => {
  const issues = [
    { number: 34, title: 'Crash on Launch' },
    { number: 340, title: 'Other' },
    { number: 7, title: 'Dark mode' },
  ]

  it('keeps everything for a blank search', () => {
    expect(filterIssues(issues, '  ')).toBe(issues)
  })

  it('matches a trimmed, lower-cased query against #<number> and the title', () => {
    expect(filterIssues(issues, ' LAUNCH ').map((issue) => issue.number)).toEqual([34])
    expect(filterIssues(issues, '#34').map((issue) => issue.number)).toEqual([34, 340])
    expect(filterIssues(issues, '7').map((issue) => issue.number)).toEqual([7])
    expect(filterIssues(issues, 'nothing')).toEqual([])
  })
})

describe('resolvePullRequest', () => {
  const mine = { status: 'ok' as const, items: [{ url: 'u1' }] }
  const found = { status: 'ok' as const, items: [{ url: 'u2' }] }

  it('resolves against the default list while the search is blank, and the results otherwise', () => {
    expect(resolvePullRequest('u1', ' ', mine, found)).toEqual({ url: 'u1' })
    expect(resolvePullRequest('u2', ' ', mine, found)).toBeNull()
    expect(resolvePullRequest('u2', 'q', mine, found)).toEqual({ url: 'u2' })
    expect(resolvePullRequest('u1', 'q', mine, found)).toBeNull()
  })

  it('is null with no selection, no results yet, or a failed read', () => {
    expect(resolvePullRequest(null, '', mine, found)).toBeNull()
    expect(resolvePullRequest('u2', 'q', mine, null)).toBeNull()
    expect(resolvePullRequest('u1', '', { status: 'unavailable', message: 'x' }, found)).toBeNull()
  })
})
