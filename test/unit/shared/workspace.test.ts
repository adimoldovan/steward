import { describe, expect, it } from 'vitest'
import {
  abbreviateTilde,
  allWorktreesOf,
  autoPullsOnActivate,
  resolvedIssueSource,
  resolvedPullRequestsFilter,
  showsIssues,
  ARCHIVE_RETENTION,
  expandTilde,
  expiredArchivedIDs,
  forPlainWorktree,
  isPurgeableArchive,
  forWorktree,
  hasFolderSharingChild,
  isGitBackedWorktree,
  isLiveGitWorktree,
  resolvedGhCommand,
  resolvedBrowserURL,
  resolvedGroup,
  rootWorkspaces,
  worktreesOf,
  type Workspace,
} from '../../../src/shared/workspace.ts'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    path: overrides.path ?? `~/${overrides.id}`,
    parentID: overrides.parentID ?? null,
    group: overrides.group ?? null,
    archivedAt: overrides.archivedAt ?? null,
    plainWorktree: overrides.plainWorktree ?? false,
    claudeCommand: overrides.claudeCommand ?? null,
    remoteCommand: overrides.remoteCommand ?? null,
    ghCommand: overrides.ghCommand ?? null,
    browserURL: overrides.browserURL ?? null,
    workStatus: overrides.workStatus ?? null,
    parked: overrides.parked ?? false,
    autoPullOnActivate: overrides.autoPullOnActivate ?? null,
    issuesEnabled: overrides.issuesEnabled ?? null,
    issueSource: overrides.issueSource ?? null,
    fizzyBoardID: overrides.fizzyBoardID ?? null,
    pullRequestsEnabled: overrides.pullRequestsEnabled ?? null,
    pullRequestsFilter: overrides.pullRequestsFilter ?? null,
    commands: overrides.commands ?? null,
  }
}

// Typed as every field but the ones a worktree owns, so a new setting fails the typecheck here
// until it is listed — and then fails the snapshot tests until the builders copy it.
type Settings = Omit<
  Workspace,
  'id' | 'name' | 'path' | 'parentID' | 'group' | 'archivedAt' | 'plainWorktree' | 'workStatus' | 'parked' | 'displayPath'
>

const EVERY_SETTING: Settings = {
  claudeCommand: 'sv claude',
  remoteCommand: 'orb -m dev',
  ghCommand: ' ghe ',
  browserURL: ' localhost:3000 ',
  commands: [{ name: 'Test', command: 'npm test', shortcut: null }],
  autoPullOnActivate: false,
  issuesEnabled: false,
  issueSource: 'fizzy',
  fizzyBoardID: 'board-1',
  pullRequestsEnabled: false,
  pullRequestsFilter: 'mine',
}

function pickSettings(w: Workspace): Settings {
  return Object.fromEntries(Object.keys(EVERY_SETTING).map((key) => [key, w[key as keyof Settings]])) as Settings
}

describe('resolvedGroup', () => {
  it.each([
    ['trims surrounding whitespace', ' Work ', 'Work'],
    ['collapses a blank or whitespace-only group to null', '   ', null],
    ['returns null for an absent group', null, null],
    ['flattens interior newlines to spaces', 'Work\nStuff', 'Work Stuff'],
  ])('%s', (_name, group, expected) => {
    expect(resolvedGroup(workspace({ id: 'a', group }))).toBe(expected)
  })

  // Match every character Unicode treats as a line
  // break (vertical tab, form feed, NEL, line/paragraph separator), not just \r\n/\r/\n.
  it('flattens the wider set of Unicode line breaks Swift treats as newlines', () => {
    const lineBreaks = ['\v', '\f', '\u0085', '\u2028', '\u2029']
    for (const lineBreak of lineBreaks) {
      const group = 'Work' + lineBreak + 'Stuff'
      expect(resolvedGroup(workspace({ id: 'a', group }))).toBe('Work Stuff')
    }
  })
})

describe('expandTilde', () => {
  const home = '/Users/me'

  it.each([
    ['expands a ~/... path against the given home directory', '~/projects/w', '/Users/me/projects/w'],
    ['expands a bare ~ to the home directory', '~', '/Users/me'],
    ['leaves an absolute path untouched', '/opt/notes', '/opt/notes'],
  ])('%s', (_name, path, expected) => {
    expect(expandTilde(path, home)).toBe(expected)
  })

  // Workspace paths are expanded once at the renderer bridge and again by the main-side callers
  // that take a path back from it, so a second pass has to be a no-op.
  it('is idempotent, so expanding an already-expanded path changes nothing', () => {
    expect(expandTilde(expandTilde('~/projects/w', home), home)).toBe('/Users/me/projects/w')
    expect(expandTilde(expandTilde('~', home), home)).toBe('/Users/me')
  })
})

describe('abbreviateTilde', () => {
  const home = '/Users/me'

  // The prefix row: another user whose name merely starts with this one's would otherwise be
  // written as a path inside this one's home.
  it.each([
    ['abbreviates the home directory itself', '/Users/me', '~'],
    ['abbreviates a path under the home directory', '/Users/me/code/steward', '~/code/steward'],
    ['leaves a path that only shares the prefix absolute', '/Users/meX/y', '/Users/meX/y'],
    ['leaves a path outside the home directory untouched', '/opt/notes', '/opt/notes'],
  ])('%s', (_name, path, expected) => {
    expect(abbreviateTilde(path, home)).toBe(expected)
  })
})

describe('rootWorkspaces', () => {
  it('returns only the workspaces with no parentID, in file order', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'b' }),
    ]
    expect(rootWorkspaces(list).map((w) => w.id)).toEqual(['a', 'b'])
  })

  // A dangling, self-referencing, or two-deep parentID must surface as a
  // root rather than vanishing from the sidebar (WorkspaceStore.rootWorkspaces).
  it.each([
    ['a workspace with a dangling parentID', [workspace({ id: 'a' }), workspace({ id: 'orphan', parentID: 'gone' })], ['a', 'orphan']],
    ['a self-referencing workspace', [workspace({ id: 'a' }), workspace({ id: 'loop', parentID: 'loop' })], ['a', 'loop']],
    [
      'a two-deep grandchild (a worktree of a worktree)',
      [workspace({ id: 'a' }), workspace({ id: 'b', parentID: 'a' }), workspace({ id: 'c', parentID: 'b' })],
      ['a', 'c'],
    ],
  ])('surfaces %s as a root', (_name, list, expected) => {
    expect(rootWorkspaces(list).map((w) => w.id)).toEqual(expected)
  })
})

describe('worktreesOf', () => {
  it('returns the workspaces whose parentID matches, in file order', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a' }),
      workspace({ id: 'b' }),
    ]
    expect(worktreesOf(list, 'a').map((w) => w.id)).toEqual(['a1', 'a2'])
  })

  // "archived worktrees are excluded from the sidebar"
  it('excludes archived worktrees', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', archivedAt: 810644285.038697 }),
    ]
    expect(worktreesOf(list, 'a').map((w) => w.id)).toEqual(['a1'])
  })

  // A workspace that only surfaced as a root defensively (its own parentID
  // didn't resolve) is not a genuine top-level workspace, so it has no worktrees of its own.
  it('returns nothing for a rootID that only surfaced defensively', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'loop', parentID: 'loop' }),
      workspace({ id: 'child', parentID: 'loop' }),
    ]
    expect(worktreesOf(list, 'loop')).toEqual([])
  })
})

describe('allWorktreesOf', () => {
  // Unlike worktreesOf, an archived child is still included — the settings-sheet remote-command
  // cascade must reach it too.
  it('includes archived worktrees, unlike worktreesOf', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', archivedAt: 100 }),
    ]
    expect(allWorktreesOf(list, 'a').map((w) => w.id)).toEqual(['a1', 'a2'])
  })

  // MINOR-1: the top-level guard, same as worktreesOf's. A worktree's own id is never a genuine
  // top-level root, so its own children (grandchildren of the real root) are not returned —
  // cascades only ever go down one level, from a genuine root.
  it('returns nothing for an id that is itself a worktree, even though it has children', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a1x', parentID: 'a1' }),
    ]
    expect(allWorktreesOf(list, 'a1')).toEqual([])
  })
})

// Only a child with no subpath of its own shares the parent's cwd.
describe('hasFolderSharingChild', () => {
  const parent = workspace({ id: 'p', path: '~/projects' })
  const home = '/Users/x'

  function child(overrides: Partial<Workspace>): Workspace {
    return workspace({ id: 'w', parentID: 'p', plainWorktree: true, path: '~/projects', ...overrides })
  }

  it('sees a plain worktree rooted at the parent folder, tilde or not', () => {
    expect(hasFolderSharingChild([parent, child({})], parent, home)).toBe(true)
    expect(hasFolderSharingChild([parent, child({ path: '/Users/x/projects' })], parent, home)).toBe(true)
  })

  it('ignores a plain worktree rooted at a sub-folder', () => {
    expect(hasFolderSharingChild([parent, child({ path: '~/projects/app' })], parent, home)).toBe(false)
  })

  it('ignores a git worktree, and a plain worktree of some other workspace', () => {
    expect(hasFolderSharingChild([parent, child({ plainWorktree: false })], parent, home)).toBe(false)
    expect(hasFolderSharingChild([parent, child({ parentID: 'other' })], parent, home)).toBe(false)
  })

  it('counts an archived child, whose transcripts are still the newest in the shared folder', () => {
    expect(hasFolderSharingChild([parent, child({ archivedAt: 1 })], parent, home)).toBe(true)
  })
})

describe('autoPullsOnActivate', () => {
  // MUTATION: `?? true` misspelled as `|| true`, or collapsing every falsy value instead of just
  // `null`, would flip the stored false back to true.
  it.each([
    ['true when the field is absent', null, true],
    ['the stored true', true, true],
    ['the stored false', false, false],
  ])('reads %s', (_name, autoPullOnActivate, expected) => {
    expect(autoPullsOnActivate(workspace({ id: 'a', autoPullOnActivate }))).toBe(expected)
  })
})

describe('isGitBackedWorktree', () => {
  // Unlike isLiveGitWorktree, an archived git worktree still counts — the archive/delete paths
  // need this true exactly while a worktree is archived, since that's when they run.
  it.each([
    ['false for a top-level workspace', workspace({ id: 'a' }), false],
    ['false for a plain worktree', workspace({ id: 'a1', parentID: 'a', plainWorktree: true }), false],
    ['true for an archived git worktree', workspace({ id: 'a1', parentID: 'a', archivedAt: 100 }), true],
  ])('is %s', (_name, candidate, expected) => {
    expect(isGitBackedWorktree(candidate)).toBe(expected)
  })
})

describe('isLiveGitWorktree', () => {
  // The asymmetry with isGitBackedWorktree, deliberately: the detectors must stop polling an
  // archived worktree even though it is still git-backed.
  it.each([
    ['false for a top-level workspace', workspace({ id: 'a' }), false],
    ['false for a plain worktree', workspace({ id: 'a1', parentID: 'a', plainWorktree: true }), false],
    ['false for an archived git worktree, unlike isGitBackedWorktree', workspace({ id: 'a1', parentID: 'a', archivedAt: 100 }), false],
    ['true for a live (non-archived) git worktree', workspace({ id: 'a1', parentID: 'a' }), true],
  ])('is %s', (_name, candidate, expected) => {
    expect(isLiveGitWorktree(candidate)).toBe(expected)
  })
})

describe('a worktree of a parked parent', () => {
  it('starts unparked, from either builder', () => {
    const parent = workspace({ id: 'repo-id', parked: true })
    expect(forWorktree('id-1', 'fix', '/x', '/Users/me', parent).parked).toBe(false)
    expect(forPlainWorktree('id-2', 'fix', parent).parked).toBe(false)
  })
})

describe('forWorktree', () => {
  const home = '/Users/me'

  it('stores the path tilde-abbreviated, links parentID, and is not a plain worktree', () => {
    const w = forWorktree('id-1', 'fix-bug', '/Users/me/code/steward-worktrees/fix-bug', home, workspace({ id: 'repo-id' }))
    expect(w.id).toBe('id-1')
    expect(w.name).toBe('fix-bug')
    expect(w.path).toBe('~/code/steward-worktrees/fix-bug')
    expect(w.parentID).toBe('repo-id')
    expect(w.plainWorktree).toBe(false)
  })

  // MUTATION: `commands ?? []` anywhere on this path would flatten a null list into [] — both
  // decode back to no buttons, but they are different on disk.
  it('copies the commands list verbatim, null vs [] preserved', () => {
    expect(forWorktree('id-1', 'fix-bug', '/x', home, workspace({ id: 'repo-id', commands: null })).commands).toBeNull()
    expect(forWorktree('id-1', 'fix-bug', '/x', home, workspace({ id: 'repo-id', commands: [] })).commands).toEqual([])
  })

  it("copies every one of the parent's settings verbatim", () => {
    const w = forWorktree('id-1', 'fix-bug', '/x', home, workspace({ id: 'repo-id', ...EVERY_SETTING }))
    expect(pickSettings(w)).toEqual(EVERY_SETTING)
  })

  it("does not copy the parent's group, archive date or work status", () => {
    const parent = workspace({ id: 'repo-id', group: 'Work', archivedAt: 1, workStatus: 'waitingForCI' })
    const w = forWorktree('id-1', 'fix-bug', '/x', home, parent)
    expect([w.group, w.archivedAt, w.workStatus]).toEqual([null, null, null])
  })
})

describe('resolvedGhCommand', () => {
  it.each([
    ['is gh when unset', null, 'gh'],
    ['is gh when blank', '', 'gh'],
    ['is gh when whitespace only', ' \t\n ', 'gh'],
    ['trims the spaces around a set value', '  ghe  ', 'ghe'],
  ])('%s', (_name, ghCommand, expected) => {
    expect(resolvedGhCommand(workspace({ id: 'a', ghCommand }))).toBe(expected)
  })
})

describe('resolvedBrowserURL', () => {
  it('trims a set value, and falls back to about:blank when absent or blank', () => {
    expect(resolvedBrowserURL(workspace({ id: 'a', browserURL: '  http://localhost:3000 ' }))).toBe('http://localhost:3000')
    expect(resolvedBrowserURL(workspace({ id: 'a', browserURL: null }))).toBe('about:blank')
    expect(resolvedBrowserURL(workspace({ id: 'a', browserURL: ' \n ' }))).toBe('about:blank')
  })
})

describe('forPlainWorktree', () => {
  it("shares the parent's stored path verbatim with no subpath", () => {
    expect(forPlainWorktree('id-1', 'second', workspace({ id: 'parent-id', path: '~/projects/dashboard' })).path).toBe('~/projects/dashboard')
  })

  it('roots the child at a subpath inside the parent when given one', () => {
    expect(forPlainWorktree('id-1', 'second', workspace({ id: 'parent-id', path: '~/projects' }), 'dashboard').path).toBe(
      '~/projects/dashboard',
    )
  })

  it("is a plain worktree that copies every setting but the parent's remoteCommand", () => {
    const w = forPlainWorktree('id-1', 'second', workspace({ id: 'parent-id', ...EVERY_SETTING }))
    expect(w.plainWorktree).toBe(true)
    expect(w.parentID).toBe('parent-id')
    expect(pickSettings(w)).toEqual({ ...EVERY_SETTING, remoteCommand: null })
  })

  it("does not copy the parent's group, archive date or work status", () => {
    const parent = workspace({ id: 'parent-id', group: 'Work', archivedAt: 1, workStatus: 'waitingForCI' })
    const w = forPlainWorktree('id-1', 'second', parent)
    expect([w.group, w.archivedAt, w.workStatus]).toEqual([null, null, null])
  })

  it('copies commands verbatim, null vs [] preserved', () => {
    expect(forPlainWorktree('id-1', 'second', workspace({ id: 'parent-id', commands: null })).commands).toBeNull()
    expect(forPlainWorktree('id-1', 'second', workspace({ id: 'parent-id', commands: [] })).commands).toEqual([])
  })
})

// Port of `WorkspaceStore.expiredArchivedIDs` (`WorkspaceStore.swift:245-261`). Everything here is
// on the reference-date clock: `archivedAt` is the number of **seconds** since 2001-01-01, and so
// is `now`. `retention` defaults to one week.
describe('expiredArchivedIDs', () => {
  const day = 24 * 60 * 60
  const stamp = 800_000_000

  it('is one week', () => {
    expect(ARCHIVE_RETENTION).toBe(7 * day)
  })

  it('expires exactly at the boundary, and not one second before it', () => {
    const list = [workspace({ id: 'w', parentID: 'p', archivedAt: stamp })]

    expect(expiredArchivedIDs(list, stamp + ARCHIVE_RETENTION)).toEqual(['w'])
    expect(expiredArchivedIDs(list, stamp + ARCHIVE_RETENTION - 1)).toEqual([])
  })

  it('never includes a workspace that is not archived', () => {
    const list = [
      workspace({ id: 'live', parentID: 'p' }),
      workspace({ id: 'root' }),
      workspace({ id: 'gone', parentID: 'p', archivedAt: stamp }),
    ]

    expect(expiredArchivedIDs(list, stamp + ARCHIVE_RETENTION)).toEqual(['gone'])
  })

  // The most destructive mistake available here. `archivedAt` is stamped by
  // `toReferenceDate(Date.now())` — seconds since 2001, not Unix milliseconds. A caller that hands
  // this a `Date.now()` reading puts every archive roughly 31 years past its deadline, and the
  // purge force-deletes the lot on the next launch. Both assertions are the same list: only the
  // units of `now` differ.
  it('reads a just-archived worktree as live on the reference-date clock, and as long expired on the Unix-millisecond one', () => {
    const nowMs = Date.now()
    const referenceNow = nowMs / 1000 - 978_307_200
    const list = [workspace({ id: 'w', parentID: 'p', archivedAt: referenceNow })]

    expect(expiredArchivedIDs(list, referenceNow)).toEqual([])
    expect(expiredArchivedIDs(list, nowMs)).toEqual(['w'])
  })
})

// The Swift app's own `archivedWorktrees` (`WorkspaceStore.swift:205`) filters on `isArchived`
// alone; this deliberately diverges. Archive is offered only on a worktree's row menu, so a root can
// be archived only by hand-editing the config — and the purge forces on the strength of a deadline
// the archived modal states per row, which nobody was ever shown for a root.
describe('isPurgeableArchive', () => {
  it('is true only for an archived worktree', () => {
    expect(isPurgeableArchive(workspace({ id: 'w', parentID: 'p', archivedAt: 1 }))).toBe(true)
    expect(isPurgeableArchive(workspace({ id: 'w', parentID: 'p' }))).toBe(false)
    expect(isPurgeableArchive(workspace({ id: 'root', archivedAt: 1 }))).toBe(false)
    expect(isPurgeableArchive(workspace({ id: 'root' }))).toBe(false)
  })

  it('keeps an archived root out of the purge, however long ago it was archived', () => {
    const list = [
      workspace({ id: 'root', archivedAt: 0 }),
      workspace({ id: 'child', parentID: 'root', archivedAt: 0 }),
    ]

    expect(expiredArchivedIDs(list, ARCHIVE_RETENTION)).toEqual(['child'])
  })
})

describe('showsIssues', () => {
  it('reads on when absent, and the stored value otherwise', () => {
    expect(showsIssues(workspace({ id: 'a', issuesEnabled: null }))).toBe(true)
    expect(showsIssues(workspace({ id: 'a', issuesEnabled: true }))).toBe(true)
    expect(showsIssues(workspace({ id: 'a', issuesEnabled: false }))).toBe(false)
  })
})

describe('resolvedIssueSource', () => {
  it('reads github when absent, and the stored source otherwise', () => {
    expect(resolvedIssueSource(workspace({ id: 'a', issueSource: null }))).toBe('github')
    expect(resolvedIssueSource(workspace({ id: 'a', issueSource: 'fizzy' }))).toBe('fizzy')
  })
})

describe('resolvedPullRequestsFilter', () => {
  it('reads the stored filter first, whatever the legacy toggle says', () => {
    expect(resolvedPullRequestsFilter(workspace({ id: 'a', pullRequestsFilter: 'all', pullRequestsEnabled: false }))).toBe('all')
    expect(resolvedPullRequestsFilter(workspace({ id: 'a', pullRequestsFilter: 'noPullRequests', pullRequestsEnabled: true }))).toBe('noPullRequests')
  })

  it('falls back to Mine, or to None when the legacy toggle was turned off', () => {
    expect(resolvedPullRequestsFilter(workspace({ id: 'a' }))).toBe('mine')
    expect(resolvedPullRequestsFilter(workspace({ id: 'a', pullRequestsEnabled: true }))).toBe('mine')
    expect(resolvedPullRequestsFilter(workspace({ id: 'a', pullRequestsEnabled: false }))).toBe('noPullRequests')
  })
})
