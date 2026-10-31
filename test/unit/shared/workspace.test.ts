import { describe, expect, it } from 'vitest'
import {
  abbreviateTilde,
  allWorktreesOf,
  autoPullsOnActivate,
  resolvedIssueSource,
  resolvedPullRequestsFilter,
  showsIssues,
  commandList,
  ARCHIVE_RETENTION,
  expandTilde,
  expiredArchivedIDs,
  forPlainWorktree,
  isPurgeableArchive,
  forWorktree,
  hasFolderSharingChild,
  isArchived,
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
  // TestBlankNamesAreUngroupedAndNamesMatchTrimmed
  it('trims surrounding whitespace', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: ' Work ' }))).toBe('Work')
  })

  it('collapses a blank or whitespace-only group to null', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: '   ' }))).toBeNull()
  })

  it('returns null for an absent group', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: null }))).toBeNull()
  })

  // TestMultiLineNameIsFlattenedToOneGroup
  it('flattens interior newlines to spaces', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: 'Work\nStuff' }))).toBe('Work Stuff')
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

describe('isArchived', () => {
  it('is false when archivedAt is absent', () => {
    expect(isArchived(workspace({ id: 'a', archivedAt: null }))).toBe(false)
  })

  it('is true when archivedAt is set', () => {
    expect(isArchived(workspace({ id: 'a', archivedAt: 810644285.038697 }))).toBe(true)
  })
})

describe('expandTilde', () => {
  const home = '/Users/adi'

  // TestTildeExpansion
  it('expands a ~/... path against the given home directory', () => {
    expect(expandTilde('~/projects/w', home)).toBe('/Users/adi/projects/w')
  })

  it('expands a bare ~ to the home directory', () => {
    expect(expandTilde('~', home)).toBe('/Users/adi')
  })

  it('leaves an absolute path untouched', () => {
    expect(expandTilde('/opt/notes', home)).toBe('/opt/notes')
  })

  // Workspace paths are expanded once at the renderer bridge and again by the main-side callers
  // that take a path back from it, so a second pass has to be a no-op.
  it('is idempotent, so expanding an already-expanded path changes nothing', () => {
    expect(expandTilde(expandTilde('~/projects/w', home), home)).toBe('/Users/adi/projects/w')
    expect(expandTilde(expandTilde('~', home), home)).toBe('/Users/adi')
  })
})

describe('abbreviateTilde', () => {
  const home = '/Users/adi'

  it('abbreviates the home directory itself', () => {
    expect(abbreviateTilde('/Users/adi', home)).toBe('~')
  })

  it('abbreviates a path under the home directory', () => {
    expect(abbreviateTilde('/Users/adi/code/steward', home)).toBe('~/code/steward')
  })

  // The `/` in the prefix test is the whole of this: another user whose name merely starts with
  // this one's would otherwise be written as a path inside this one's home.
  it('leaves a path that only shares the prefix absolute', () => {
    expect(abbreviateTilde('/Users/adiX/y', home)).toBe('/Users/adiX/y')
  })

  it('leaves a path outside the home directory untouched', () => {
    expect(abbreviateTilde('/opt/notes', home)).toBe('/opt/notes')
  })

  it('round-trips with expandTilde', () => {
    expect(expandTilde(abbreviateTilde('/Users/adi/code/steward', home), home)).toBe('/Users/adi/code/steward')
    expect(expandTilde(abbreviateTilde('/Users/adi', home), home)).toBe('/Users/adi')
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
  it('surfaces a workspace with a dangling parentID as a root', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'orphan', parentID: 'gone' })]
    expect(rootWorkspaces(list).map((w) => w.id)).toEqual(['a', 'orphan'])
  })

  it('surfaces a self-referencing workspace as a root', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'loop', parentID: 'loop' })]
    expect(rootWorkspaces(list).map((w) => w.id)).toEqual(['a', 'loop'])
  })

  it('surfaces a two-deep grandchild (a worktree of a worktree) as a root', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'b', parentID: 'a' }),
      workspace({ id: 'c', parentID: 'b' }),
    ]
    expect(rootWorkspaces(list).map((w) => w.id)).toEqual(['a', 'c'])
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

  it('returns nothing for a parent with no children', () => {
    const list = [workspace({ id: 'a' }), workspace({ id: 'b' })]
    expect(worktreesOf(list, 'a')).toEqual([])
  })

  // The real on-disk shape: archivedAt is a number, not an ISO string.
  it('excludes an archived worktree with a numeric archivedAt', () => {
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

  it('returns nothing for a parent with no children', () => {
    expect(allWorktreesOf([workspace({ id: 'a' })], 'a')).toEqual([])
  })
})

describe('commandList', () => {
  it('collapses a null commands field to an empty array', () => {
    expect(commandList(workspace({ id: 'a', commands: null }))).toEqual([])
  })

  it('returns a populated commands array as-is', () => {
    const commands = [{ name: 'Build', command: 'npm run build', shortcut: null }]
    expect(commandList(workspace({ id: 'a', commands }))).toEqual(commands)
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

  it('is false with no children at all', () => {
    expect(hasFolderSharingChild([parent], parent, home)).toBe(false)
  })
})

describe('autoPullsOnActivate', () => {
  it('reads true when the field is absent', () => {
    expect(autoPullsOnActivate(workspace({ id: 'a', autoPullOnActivate: null }))).toBe(true)
  })

  it('reads the stored true', () => {
    expect(autoPullsOnActivate(workspace({ id: 'a', autoPullOnActivate: true }))).toBe(true)
  })

  // MUTATION: `?? true` misspelled as `|| true`, or collapsing every falsy value instead of just
  // `null`, would flip this back to true.
  it('reads the stored false', () => {
    expect(autoPullsOnActivate(workspace({ id: 'a', autoPullOnActivate: false }))).toBe(false)
  })
})

describe('isGitBackedWorktree', () => {
  it('is false for a top-level workspace', () => {
    expect(isGitBackedWorktree(workspace({ id: 'a' }))).toBe(false)
  })

  it('is false for a plain worktree', () => {
    expect(isGitBackedWorktree(workspace({ id: 'a1', parentID: 'a', plainWorktree: true }))).toBe(false)
  })

  // Unlike isLiveGitWorktree, an archived git worktree still counts — the archive/delete paths
  // need this true exactly while a worktree is archived, since that's when they run.
  it('is true for an archived git worktree', () => {
    expect(isGitBackedWorktree(workspace({ id: 'a1', parentID: 'a', archivedAt: 100 }))).toBe(true)
  })
})

describe('isLiveGitWorktree', () => {
  it('is false for a top-level workspace', () => {
    expect(isLiveGitWorktree(workspace({ id: 'a' }))).toBe(false)
  })

  it('is false for a plain worktree', () => {
    expect(isLiveGitWorktree(workspace({ id: 'a1', parentID: 'a', plainWorktree: true }))).toBe(false)
  })

  // The asymmetry with isGitBackedWorktree, deliberately: the detectors must stop polling an
  // archived worktree even though it is still git-backed.
  it('is false for an archived git worktree, unlike isGitBackedWorktree', () => {
    expect(isLiveGitWorktree(workspace({ id: 'a1', parentID: 'a', archivedAt: 100 }))).toBe(false)
  })

  it('is true for a live (non-archived) git worktree', () => {
    expect(isLiveGitWorktree(workspace({ id: 'a1', parentID: 'a' }))).toBe(true)
  })
})

describe('a worktree of a parked parent', () => {
  it('starts unparked, from either builder', () => {
    const parent = workspace({ id: 'repo-id', parked: true })
    expect(forWorktree('id-1', 'fix', '/x', '/Users/adi', parent).parked).toBe(false)
    expect(forPlainWorktree('id-2', 'fix', parent).parked).toBe(false)
  })
})

describe('forWorktree', () => {
  const home = '/Users/adi'

  it('stores the path tilde-abbreviated, links parentID, and is not a plain worktree', () => {
    const w = forWorktree('id-1', 'fix-bug', '/Users/adi/code/steward-worktrees/fix-bug', home, workspace({ id: 'repo-id' }))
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
  it('is gh when unset', () => {
    expect(resolvedGhCommand(workspace({ id: 'a', ghCommand: null }))).toBe('gh')
  })

  it('is gh when blank or whitespace only', () => {
    expect(resolvedGhCommand(workspace({ id: 'a', ghCommand: '' }))).toBe('gh')
    expect(resolvedGhCommand(workspace({ id: 'a', ghCommand: ' \t\n ' }))).toBe('gh')
  })

  it('trims the spaces around a set value', () => {
    expect(resolvedGhCommand(workspace({ id: 'a', ghCommand: '  ghe  ' }))).toBe('ghe')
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

  it('takes an injectable retention, so the cutoff is testable with no clock', () => {
    const list = [workspace({ id: 'w', parentID: 'p', archivedAt: stamp })]

    expect(expiredArchivedIDs(list, stamp + 10, 10)).toEqual(['w'])
    expect(expiredArchivedIDs(list, stamp + 10, 11)).toEqual([])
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
