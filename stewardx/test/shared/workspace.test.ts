import { describe, expect, it } from 'vitest'
import {
  abbreviateTilde,
  allWorktreesOf,
  commandList,
  expandTilde,
  hasFolderSharingChild,
  isArchived,
  resolvedGroup,
  rootWorkspaces,
  worktreesOf,
  type Workspace,
} from '../../src/shared/workspace.ts'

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
    workStatus: overrides.workStatus ?? null,
    commands: overrides.commands ?? null,
  }
}

describe('resolvedGroup', () => {
  // survey §3, testBlankNamesAreUngroupedAndNamesMatchTrimmed
  it('trims surrounding whitespace', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: ' Work ' }))).toBe('Work')
  })

  it('collapses a blank or whitespace-only group to null', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: '   ' }))).toBeNull()
  })

  it('returns null for an absent group', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: null }))).toBeNull()
  })

  // survey §3, testMultiLineNameIsFlattenedToOneGroup
  it('flattens interior newlines to spaces', () => {
    expect(resolvedGroup(workspace({ id: 'a', group: 'Work\nStuff' }))).toBe('Work Stuff')
  })

  // Review finding 4: match every character Swift's `Character.isNewline` treats as a line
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

  // survey §9, testTildeExpansion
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

  // Review finding 3: a dangling, self-referencing, or two-deep parentID must surface as a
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

  // survey §1: "archived worktrees are excluded from the sidebar"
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

  // The real on-disk shape (review finding 1): archivedAt is a number, not an ISO string.
  it('excludes an archived worktree with a numeric archivedAt', () => {
    const list = [
      workspace({ id: 'a' }),
      workspace({ id: 'a1', parentID: 'a' }),
      workspace({ id: 'a2', parentID: 'a', archivedAt: 810644285.038697 }),
    ]
    expect(worktreesOf(list, 'a').map((w) => w.id)).toEqual(['a1'])
  })

  // Review finding 3: a workspace that only surfaced as a root defensively (its own parentID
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
  // cascade must reach it too (fact 7).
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

// survey §8.22: only a child with no subpath of its own shares the parent's cwd.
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
