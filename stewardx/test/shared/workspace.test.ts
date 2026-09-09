import { describe, expect, it } from 'vitest'
import {
  expandTilde,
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
    expect(isArchived(workspace({ id: 'a', archivedAt: '2026-09-01T12:00:00Z' }))).toBe(true)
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
      workspace({ id: 'a2', parentID: 'a', archivedAt: '2026-09-01T12:00:00Z' }),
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
