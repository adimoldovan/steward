import { describe, expect, it } from 'vitest'
import {
  collapsedNames,
  displayOrder,
  names,
  sections,
  togglingCollapse,
} from '../../../src/shared/grouping.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function root(id: string, group: string | null = null): Workspace {
  return {
    id,
    name: id,
    path: `~/${id}`,
    parentID: null,
    group,
    archivedAt: null,
    plainWorktree: false,
    claudeCommand: null,
    remoteCommand: null,
    ghCommand: null,
    browserURL: null,
    workStatus: null,
    autoPullOnActivate: null,
    issuesEnabled: null,
    issueSource: null,
    fizzyBoardID: null,
    pullRequestsEnabled: null,
    pullRequestsFilter: null,
    commands: null,
  }
}

describe('sections', () => {
  // testUngroupedRootsEachFormTheirOwnSection
  it('gives every ungrouped root its own headerless section', () => {
    const result = sections([root('a'), root('b')])
    expect(result.map((s) => s.name)).toEqual([null, null])
    expect(result.map((s) => s.roots.map((w) => w.id))).toEqual([['a'], ['b']])
  })

  // testGroupGathersLaterMembersAtItsFirstPosition
  it('gathers a later member into its group at the position of the first', () => {
    const result = sections([root('a', 'Work'), root('b'), root('c', 'Work')])
    expect(result.map((s) => s.name)).toEqual(['Work', null])
    expect(result.map((s) => s.roots.map((w) => w.id))).toEqual([['a', 'c'], ['b']])
  })

  // testMultipleGroupsKeepFirstAppearanceOrder
  it('keeps several groups in first-appearance order', () => {
    const result = sections([
      root('a'),
      root('b', 'Personal'),
      root('c', 'Work'),
      root('d', 'Personal'),
    ])
    expect(result.map((s) => s.name)).toEqual([null, 'Personal', 'Work'])
    expect(result.map((s) => s.roots.map((w) => w.id))).toEqual([['a'], ['b', 'd'], ['c']])
  })

  // testBlankNamesAreUngroupedAndNamesMatchTrimmed
  it('treats a blank name as ungrouped and matches names trimmed', () => {
    const result = sections([root('a', '   '), root('b', 'Work'), root('c', ' Work ')])
    expect(result.map((s) => s.name)).toEqual([null, 'Work'])
    expect(result.map((s) => s.roots.map((w) => w.id))).toEqual([['a'], ['b', 'c']])
  })

  // testMultiLineNameIsFlattenedToOneGroup
  it('flattens a multi-line name to one group', () => {
    const result = sections([root('a', 'Work\nStuff'), root('b', 'Work Stuff')])
    expect(result.map((s) => s.name)).toEqual(['Work Stuff'])
    expect(result.map((s) => s.roots.map((w) => w.id))).toEqual([['a', 'b']])
  })
})

describe('displayOrder', () => {
  // testDisplayOrderIsTheFlattenedSections
  it('is the sections flattened', () => {
    const roots = [root('a', 'Work'), root('b'), root('c', 'Work')]
    expect(displayOrder(roots).map((w) => w.id)).toEqual(['a', 'c', 'b'])
  })
})

describe('names', () => {
  // testNamesListsEachGroupOnceInDisplayOrder
  it('lists each group once, in display order', () => {
    const roots = [root('a'), root('b', 'Work'), root('c', 'Personal'), root('d', 'Work')]
    expect(names(roots)).toEqual(['Work', 'Personal'])
  })
})

describe('collapsedNames', () => {
  // testCollapsedNamesDecodesTheStoredRecord
  it('decodes the stored record, intersected with the existing groups', () => {
    expect(collapsedNames(['Personal', 'Work'], ['Work', 'Personal'])).toEqual(
      new Set(['Work', 'Personal']),
    )
    expect(collapsedNames([], ['Work'])).toEqual(new Set())
  })

  // testCollapsedNamesDropsGroupsThatNoLongerExist
  it('drops a stored name whose group no longer exists', () => {
    expect(collapsedNames(['Gone', 'Work'], ['Work'])).toEqual(new Set(['Work']))
    expect(collapsedNames(['Work'], [])).toEqual(new Set())
  })
})

describe('togglingCollapse', () => {
  // testTogglingCollapseFoldsShutThenOpen
  it('folds a group shut, then open again, sorted', () => {
    const existing = ['Work', 'Personal']
    const folded = togglingCollapse('Work', [], existing)
    expect(folded).toEqual(['Work'])

    const both = togglingCollapse('Personal', folded, existing)
    expect(both).toEqual(['Personal', 'Work'])

    expect(togglingCollapse('Work', both, existing)).toEqual(['Personal'])
  })

  // testTogglingCollapsePrunesVanishedGroups
  it('prunes stale names while toggling', () => {
    expect(togglingCollapse('Work', ['Gone'], ['Work'])).toEqual(['Work'])
  })
})
