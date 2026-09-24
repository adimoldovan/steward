import { describe, expect, it } from 'vitest'
import {
  canUseWorktreeName,
  filterIssues,
  linearKeySaveOutcome,
  newWorktreeTabs,
  nextPromptName,
  nextSuggestedWorktreeName,
  promptHasContents,
  promptNameAfterFileLoad,
  resolvePullRequest,
  showsIssueTab,
  showsPullRequestTab,
  unaddedWorktrees,
  usedWorktreeNamesForPlainParent,
  usedWorktreeNamesForRepo,
  worktreeNameLabel,
} from '../../../src/shared/newWorktreeSheet.ts'
import type { ExistingWorktreesResult } from '../../../src/shared/gitWorktree.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'a',
    name: 'steward',
    path: '~/code/steward',
    parentID: null,
    group: null,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    parked: false,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
    ...overrides,
  }
}

const identity = (path: string): string => path

describe('worktreeNameLabel', () => {
  // MUTATION: dropping the empty-first check (e.g. testing format before trim) leaves this red —
  // an all-whitespace name must read as "enter a name", not "not valid".
  it('empty (including all-whitespace) reads "Enter a name."', () => {
    expect(worktreeNameLabel('', null)).toBe('Enter a name.')
    expect(worktreeNameLabel('   ', null)).toBe('Enter a name.')
  })

  // MUTATION: skipping the format check (e.g. `isValid` never consulted) leaves this red — a name
  // with a forbidden character would otherwise read as available.
  it('format-invalid reads "Not a valid branch/folder name."', () => {
    expect(worktreeNameLabel('has space', null)).toBe('Not a valid branch/folder name.')
  })

  // MUTATION: comparing against `currentName` before trimming, or dropping the branch, leaves this
  // red — this state only exists for the rename sheet; the New Worktree sheet never
  // passes `currentName`, so a plain create never hits it.
  it('equal to currentName reads "Enter a new name." — rename sheet only', () => {
    expect(worktreeNameLabel('main', null, 'main')).toBe('Enter a new name.')
    expect(worktreeNameLabel('main', null, null)).not.toBe('Enter a new name.')
  })

  // MUTATION: checking `usedNames` before the unchanged-name check, or ignoring it, leaves this red.
  it('already in usedNames reads "That name is already taken."', () => {
    expect(worktreeNameLabel('taken', new Set(['taken']))).toBe('That name is already taken.')
  })

  it('otherwise reads "Available."', () => {
    expect(worktreeNameLabel('fresh', new Set(['other']))).toBe('Available.')
  })

  // MUTATION: reading `usedNames.has(...)` without the `usedNames !== null` guard throws on a
  // `null` set instead of returning "Available." — the mutant crashes this case rather than passing it.
  it('not-yet-loaded (null): format validity alone reads "Available."', () => {
    expect(worktreeNameLabel('anything-valid', null)).toBe('Available.')
  })
})

describe('canUseWorktreeName', () => {
  // MUTATION: gating on a looser or stricter rule than the label (e.g. allowing an unchanged name,
  // or refusing a taken one only when `usedNames` is non-empty) leaves this red.
  it('is true exactly when the label would read "Available."', () => {
    expect(canUseWorktreeName('fresh', new Set(['taken']))).toBe(true)
    expect(canUseWorktreeName('taken', new Set(['taken']))).toBe(false)
    expect(canUseWorktreeName('', new Set())).toBe(false)
    expect(canUseWorktreeName('has space', new Set())).toBe(false)
    expect(canUseWorktreeName('main', new Set(), 'main')).toBe(false)
  })

  // MUTATION: refusing every name while the taken-name set is still
  // loading (treating `null` as "everything is taken", or as an empty set is fine but only by
  // accident). A valid, arbitrary name must be creatable before the set has loaded.
  it('not-yet-loaded (null): format validity alone is enough', () => {
    expect(canUseWorktreeName('anything-valid', null)).toBe(true)
    expect(canUseWorktreeName('', null)).toBe(false)
    expect(canUseWorktreeName('has space', null)).toBe(false)
  })
})

describe('nextSuggestedWorktreeName', () => {
  // MUTATION: forgetting to fold the current field value into the exclusion set leaves this red —
  // a click could redraw the same name that's already showing.
  it('excludes the current field value even when it is not in usedNames', () => {
    const name = nextSuggestedWorktreeName(new Set(), 'aurora', ['aurora', 'basalt'], () => 0)
    expect(name).toBe('basalt')
  })

  it('excludes usedNames too', () => {
    const name = nextSuggestedWorktreeName(new Set(['aurora']), '', ['aurora', 'basalt'], () => 0)
    expect(name).toBe('basalt')
  })
})

describe('nextPromptName — the auto-until-takeover rule', () => {
  // MUTATION (half 1): dropping the re-derivation — returning `current` unchanged instead of the
  // freshly derived name — leaves this red. While the field still equals the last auto value
  // (including empty/empty), typing must keep deriving the name from the prompt.
  it('still auto (current === auto, including empty/empty): re-derives from the new contents', () => {
    const next = nextPromptName('Fix the login flow', '', '')
    expect(next).toEqual({ name: 'fix-the-login-flow', auto: 'fix-the-login-flow' })
  })

  it('still auto after a prior derivation: keeps tracking new contents', () => {
    const next = nextPromptName('Something else entirely', 'fix-the-login-flow', 'fix-the-login-flow')
    expect(next).toEqual({ name: 'something-else-entirely', auto: 'something-else-entirely' })
  })

  // MUTATION (half 2): re-deriving unconditionally (ignoring whether the user edited the name)
  // leaves this red only with a fixture where `current !== auto` — a fixture at the degenerate
  // empty/empty value can't catch it, since re-deriving and preserving agree there.
  it('user-edited (current !== auto): the typed name is preserved untouched', () => {
    const next = nextPromptName('Fix the login flow', 'my-custom-name', 'fix-the-login-flow')
    expect(next).toEqual({ name: 'my-custom-name', auto: 'fix-the-login-flow' })
  })
})

describe('promptNameAfterFileLoad — the file-load take-over', () => {
  // MUTATION: returning a non-empty `auto` (e.g. mirroring `name`) instead of `""` leaves this red
  // — the empty `auto` is what makes the name differ from `auto`, which is what stops the next
  // keystroke's change handler from re-deriving over the file-derived name.
  it('a signal-carrying file name takes over: name from the file, auto left empty', () => {
    const next = promptNameAfterFileLoad('fix-onboarding.md', 'irrelevant contents')
    expect(next).toEqual({ name: 'fix-onboarding', auto: '' })
    expect(next.name).not.toBe(next.auto)
  })

  // MUTATION: falling back to the raw contents instead of routing through `nextPromptName` leaves
  // this red for a marker file name whose contents still carry no signal — both name and auto must
  // land on the *same* derived value (possibly ""), matching what typing that text fresh would do.
  it('a generic file name (no signal) falls back to the loaded text, same as a fresh derivation', () => {
    const next = promptNameAfterFileLoad('prompt-3.md', 'Refactor the session store')
    expect(next).toEqual({ name: 'refactor-the-session-store', auto: 'refactor-the-session-store' })
  })

  it('neither the file name nor the text carries signal: both land on ""', () => {
    const next = promptNameAfterFileLoad('prompt.md', '   ')
    expect(next).toEqual({ name: '', auto: '' })
  })
})

describe('promptHasContents', () => {
  it('gates on non-whitespace text', () => {
    expect(promptHasContents('')).toBe(false)
    expect(promptHasContents('   \n\t')).toBe(false)
    expect(promptHasContents('  x  ')).toBe(true)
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

  // MUTATION: passing the failure straight through the filter loop instead of an early return
  // leaves this red only if the loop would otherwise crash or silently drop it — the real risk is
  // filtering `.worktrees` unconditionally without a type check, which would read `.worktrees` off
  // an `unavailable` value. This fixture catches both: the message must survive untouched.
  it('an unavailable listing passes straight through, message intact', () => {
    const unavailable: ExistingWorktreesResult = { type: 'unavailable', message: 'git could not answer' }
    expect(unaddedWorktrees(unavailable, [], '/home/me', identity)).toEqual(unavailable)
  })

  // MUTATION: filtering `workspaces` by `!isArchived` (or any archived check) before building the
  // excluded set leaves this red — an archived workspace's path must still drop the matching row,
  // since it comes back through the archive modal, not the Existing tab.
  it('excludes an archived workspace path exactly like a live one', () => {
    const archived = workspace({ path: '~/code/one', archivedAt: 1700000000000 })
    const resolve = (path: string): string =>
      path === '/home/me/code/one' ? '/repo-worktrees/one' : path
    const result = unaddedWorktrees(listing, [archived], '/home/me', resolve)
    expect(result).toEqual({ type: 'worktrees', worktrees: [{ path: '/repo-worktrees/two', branch: null }] })
  })

  // MUTATION: comparing raw paths instead of `resolvePath(...)`'s output leaves this red — a
  // workspace reached through a symlink would fail to match the git-resolved listing.
  it('matches on the resolved path, not the raw one', () => {
    const symlinked = workspace({ path: '~/code/link-to-one' })
    const resolve = (path: string): string =>
      path === '/home/me/code/link-to-one' ? '/repo-worktrees/one' : path
    const result = unaddedWorktrees(listing, [symlinked], '/home/me', resolve)
    expect(result).toEqual({ type: 'worktrees', worktrees: [{ path: '/repo-worktrees/two', branch: null }] })
  })

  it('keeps a worktree with no matching workspace', () => {
    const result = unaddedWorktrees(listing, [], '/home/me', identity)
    expect(result).toEqual(listing)
  })
})

describe('usedWorktreeNamesForRepo', () => {
  const parent = workspace({ id: 'p' })
  const children = [workspace({ id: 'c1', name: 'ember', parentID: 'p' })]

  it('unions live children, local branches and the sibling container, deduplicated', async () => {
    const used = await usedWorktreeNamesForRepo(
      parent,
      children,
      '/repo',
      null,
      async () => new Set(['ember', 'cobalt']),
      async () => ['cobalt', 'left-behind'],
    )
    expect([...used].sort()).toEqual(['cobalt', 'ember', 'left-behind'])
  })

  // MUTATION: reading the container from the repo path itself, rather than `worktreeContainer`'s
  // sibling `<repo>-worktrees/` directory, leaves this red.
  it('reads the container beside the repo, not the repo directory itself', async () => {
    let requestedPath = ''
    await usedWorktreeNamesForRepo(
      parent,
      [],
      '/code/steward',
      null,
      async () => new Set(),
      async (path) => {
        requestedPath = path
        return []
      },
    )
    expect(requestedPath).toBe('/code/steward-worktrees')
  })

  it('reads the container under the worktrees folder when one is set', async () => {
    let requestedPath = ''
    await usedWorktreeNamesForRepo(parent, [], '/code/steward', '/shared/worktrees', async () => new Set(), async (path) => {
      requestedPath = path
      return []
    })
    expect(requestedPath).toBe('/shared/worktrees/steward')
  })

  it('is just the live children when git and the container both answer empty', async () => {
    const used = await usedWorktreeNamesForRepo(parent, children, '/repo', null, async () => new Set(), async () => [])
    expect([...used]).toEqual(['ember'])
  })
})

describe('usedWorktreeNamesForPlainParent', () => {
  it('includes an archived child, unlike a live-only listing', () => {
    const used = usedWorktreeNamesForPlainParent([
      workspace({ id: 'c1', name: 'ember', parentID: 'p' }),
      workspace({ id: 'c2', name: 'cobalt', parentID: 'p', archivedAt: 1700000000000 }),
    ])
    expect([...used].sort()).toEqual(['cobalt', 'ember'])
  })

  it('is empty for a parent with no children', () => {
    expect([...usedWorktreeNamesForPlainParent([])]).toEqual([])
  })
})

describe('the source tabs', () => {
  it('drops the Pull Request tab for a plain worktree or pull requests off (showsPullRequestTab)', () => {
    expect(showsPullRequestTab(true, false)).toBe(true)
    expect(showsPullRequestTab(false, false)).toBe(false)
    expect(showsPullRequestTab(true, true)).toBe(false)
    expect(showsPullRequestTab(false, true)).toBe(false)
  })

  it('keeps the Issue tab on a plain worktree only for a Fizzy source, and never with the Issues pane off', () => {
    expect(showsIssueTab(true, false, 'github')).toBe(true)
    expect(showsIssueTab(true, false, 'fizzy')).toBe(true)
    expect(showsIssueTab(true, true, 'github')).toBe(false)
    expect(showsIssueTab(true, true, 'fizzy')).toBe(true)
    expect(showsIssueTab(false, false, 'github')).toBe(false)
    expect(showsIssueTab(false, true, 'fizzy')).toBe(false)
  })

  it('lists the tabs in the Swift picker order, Linear always last', () => {
    expect(newWorktreeTabs(false, true, true)).toEqual(['blank', 'existing', 'issue', 'pullRequest', 'prompt', 'linear'])
    expect(newWorktreeTabs(false, false, false)).toEqual(['blank', 'existing', 'prompt', 'linear'])
    expect(newWorktreeTabs(true, true, true)).toEqual(['blank', 'issue', 'prompt', 'linear'])
    expect(newWorktreeTabs(true, false, false)).toEqual(['blank', 'prompt', 'linear'])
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

describe('linearKeySaveOutcome', () => {
  it('never saves a blank entry', async () => {
    const saved: string[] = []
    expect(await linearKeySaveOutcome(' \n\t ', async (key) => (saved.push(key), true))).toBe('blank')
    expect(saved).toEqual([])
  })

  it('saves the trimmed key and reports the store answer', async () => {
    const saved: string[] = []
    expect(await linearKeySaveOutcome(' lin_api_x ', async (key) => (saved.push(key), true))).toBe('saved')
    expect(await linearKeySaveOutcome('lin_api_y', async () => false)).toBe('failed')
    expect(saved).toEqual(['lin_api_x'])
  })
})
