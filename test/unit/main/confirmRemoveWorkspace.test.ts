import type { MessageBoxOptions } from 'electron'
import { describe, expect, it } from 'vitest'
import {
  confirmPermanentWorktreeDelete,
  confirmRemoveWorkspace,
  permanentDeleteMessage,
  removalMessage,
} from '../../../src/main/confirmRemoveWorkspace.ts'
import type { UnsavedDeps } from '../../../src/main/quitGuard.ts'
import type { DirtyDocument, SaveDocumentsResult } from '../../../src/shared/unsavedChanges.ts'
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

function deps(
  responses: number[],
  dirty: readonly DirtyDocument[] | null = [],
  saved: SaveDocumentsResult | null = { cancelled: false, failed: [] },
) {
  const asked: MessageBoxOptions[] = []
  const scopes: unknown[] = []
  const saves: (readonly DirtyDocument[])[] = []
  const unsaved: UnsavedDeps = {
    dirtyDocuments: async (ids) => (scopes.push(ids), dirty),
    saveDocuments: async (documents) => (saves.push(documents), saved),
    ask: async (options) => (asked.push(options), responses.shift() ?? 1),
  }
  return { unsaved, asked, scopes, saves }
}

const doc = (name: string, workspaceID = 'a'): DirtyDocument => ({ path: `/w/${name}`, name, workspaceID })

describe('removalMessage', () => {
  it('varies the worktree count exactly as Steward does', () => {
    const root = workspace({ id: 'a', name: 'steward' })
    const one = workspace({ id: 'a1', name: 'fix', parentID: 'a' })
    const two = workspace({ id: 'a2', name: 'other', parentID: 'a' })

    expect(removalMessage([root], 'a')).toBe('Remove workspace “steward” from StewardX?')
    expect(removalMessage([root, one], 'a')).toBe(
      'Remove workspace “steward” and its worktree from StewardX?',
    )
    expect(removalMessage([root, one, two], 'a')).toBe(
      'Remove workspace “steward” and its 2 worktrees from StewardX?',
    )
  })

  // The cascade removes archived children too, so a sentence that skipped them would promise less
  // than the removal takes.
  it('counts an archived worktree child', () => {
    const list = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', parentID: 'a' }),
      workspace({ id: 'a2', name: 'old', parentID: 'a', archivedAt: 1 }),
    ]

    expect(removalMessage(list, 'a')).toBe('Remove workspace “steward” and its 2 worktrees from StewardX?')
  })

  it('is null for an id that is not in the list', () => {
    expect(removalMessage([workspace()], 'missing')).toBeNull()
  })
})

describe('confirmRemoveWorkspace', () => {
  const family = [workspace(), workspace({ id: 'a1', name: 'fix', parentID: 'a' }), workspace({ id: 'a2', parentID: 'a', archivedAt: 1 })]

  // The index the code treats as "do it" is 0, so the array's order is load-bearing: swap it and
  // Cancel performs the removal.
  it('with nothing unsaved, asks the plain removal prompt, Remove first and Cancel the default and escape', async () => {
    const d = deps([1])

    await expect(confirmRemoveWorkspace(d.unsaved, [workspace()], 'a')).resolves.toBe(false)

    expect(d.asked).toEqual([
      {
        type: 'warning',
        message: 'Remove workspace “steward” from StewardX?',
        detail: 'This closes the running sessions and open tabs. The folders, files, and any git worktrees stay on disk.',
        buttons: ['Remove', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      },
    ])
  })

  it('answers true only for the Remove button', async () => {
    await expect(confirmRemoveWorkspace(deps([0]).unsaved, [workspace()], 'a')).resolves.toBe(true)
    await expect(confirmRemoveWorkspace(deps([1]).unsaved, [workspace()], 'a')).resolves.toBe(false)
  })

  it('asks nothing, and refuses, for a workspace that is no longer in the list', async () => {
    const d = deps([0])

    await expect(confirmRemoveWorkspace(d.unsaved, [workspace()], 'gone')).resolves.toBe(false)
    expect(d.asked).toEqual([])
    expect(d.scopes).toEqual([])
  })

  it('checks the buffers of the workspace and every worktree the removal cascades to, archived ones included', async () => {
    const d = deps([1])

    await confirmRemoveWorkspace(d.unsaved, family, 'a')

    expect(d.scopes).toEqual([['a', 'a1', 'a2']])
  })

  it('with unsaved buffers, the Save prompt is the confirmation: Cancel removes nothing and saves nothing', async () => {
    const d = deps([1], [doc('a.md', 'a1')])

    await expect(confirmRemoveWorkspace(d.unsaved, family, 'a')).resolves.toBe(false)

    expect(d.asked).toEqual([
      {
        type: 'warning',
        message: 'Do you want to save the changes you made to a.md?',
        detail: 'Deleting the workspace will discard your changes if you don’t save them.',
        buttons: ['Save', 'Cancel', 'Don’t Save'],
        defaultId: 0,
        cancelId: 1,
      },
    ])
    expect(d.saves).toEqual([])
  })

  it('Don’t Save proceeds without saving and without a second prompt', async () => {
    const d = deps([2], [doc('a.md'), doc('b.md')])

    await expect(confirmRemoveWorkspace(d.unsaved, family, 'a')).resolves.toBe(true)

    expect(d.asked.map((options) => options.message)).toEqual([
      'You have unsaved changes in 2 files. Do you want to save them before deleting?',
    ])
    expect(d.asked[0]?.buttons).toEqual(['Save All', 'Cancel', 'Don’t Save'])
    expect(d.saves).toEqual([])
  })

  it('Save All saves every listed buffer, then proceeds', async () => {
    const d = deps([0], [doc('a.md'), doc('b.md', 'a1')])

    await expect(confirmRemoveWorkspace(d.unsaved, family, 'a')).resolves.toBe(true)

    expect(d.saves).toEqual([[doc('a.md'), doc('b.md', 'a1')]])
    expect(d.asked).toHaveLength(1)
  })

  it('a failed save aborts the removal and reports it with the deleting consequence', async () => {
    const d = deps([0, 0], [doc('a.md')], { cancelled: false, failed: [{ name: 'a.md', reason: 'EACCES: permission denied' }] })

    await expect(confirmRemoveWorkspace(d.unsaved, family, 'a')).resolves.toBe(false)

    expect(d.asked[1]).toEqual({
      type: 'warning',
      message: 'Couldn’t save “a.md”.',
      detail: 'EACCES: permission denied. Deleting was cancelled so your changes aren’t lost. a.md still has unsaved edits.',
      buttons: ['OK'],
    })
  })

  it('a conflict cancelled during Save All aborts the removal', async () => {
    const d = deps([0], [doc('a.md')], { cancelled: true, failed: [] })

    await expect(confirmRemoveWorkspace(d.unsaved, family, 'a')).resolves.toBe(false)
  })

  it('asks whether to remove anyway when the renderer does not answer, with Cancel the default', async () => {
    const remove = deps([0], null)
    await expect(confirmRemoveWorkspace(remove.unsaved, family, 'a')).resolves.toBe(true)
    expect(remove.asked).toEqual([
      {
        type: 'warning',
        message: 'StewardX couldn’t check for unsaved changes. Remove anyway?',
        buttons: ['Remove', 'Cancel'],
        defaultId: 1,
        cancelId: 1,
      },
    ])

    await expect(confirmRemoveWorkspace(deps([1], null).unsaved, family, 'a')).resolves.toBe(false)
  })
})

describe('permanentDeleteMessage', () => {
  it('names one file and counts several', () => {
    expect(permanentDeleteMessage([doc('a.md')])).toBe('“a.md” has unsaved changes. Delete this worktree anyway?')
    expect(permanentDeleteMessage([doc('a.md'), doc('b.md'), doc('c.md')])).toBe(
      'This worktree has unsaved changes in 3 files. Delete it anyway?',
    )
  })
})

describe('confirmPermanentWorktreeDelete', () => {
  it('with nothing unsaved, asks the permanence prompt and proceeds only on Delete', async () => {
    const d = deps([0])
    await expect(confirmPermanentWorktreeDelete(d.unsaved, 'wt', true)).resolves.toBe(true)
    expect(d.scopes).toEqual([['wt']])
    expect(d.asked[0]).toMatchObject({ message: 'Permanently delete this worktree?', buttons: ['Delete', 'Cancel'], cancelId: 1 })

    await expect(confirmPermanentWorktreeDelete(deps([1]).unsaved, 'wt', true)).resolves.toBe(false)
  })

  // Review finding 3 (a ruling): a plain worktree shares its parent's folder, and nothing leaves disk.
  it('promises git worktree remove for a git worktree, and only the entry for a plain one', async () => {
    const git = deps([1])
    await confirmPermanentWorktreeDelete(git.unsaved, 'wt', true)
    const plain = deps([1])
    await confirmPermanentWorktreeDelete(plain.unsaved, 'p', false)

    expect(git.asked[0]?.detail).toBe('This removes the worktree from disk with git worktree remove. It can’t be undone.')
    expect(plain.asked[0]?.detail).toBe(
      'This removes the worktree from StewardX. The folder it shares with its parent stays on disk.',
    )
    // Same title and buttons for both: only the sentence about the disk differs.
    expect(plain.asked[0]?.message).toBe(git.asked[0]?.message)
    expect(plain.asked[0]?.buttons).toEqual(git.asked[0]?.buttons)
  })

  it('with unsaved buffers, offers Delete Anyway and never saves', async () => {
    const proceed = deps([0], [doc('a.md', 'wt')])
    await expect(confirmPermanentWorktreeDelete(proceed.unsaved, 'wt', true)).resolves.toBe(true)
    expect(proceed.asked[0]?.buttons).toEqual(['Delete Anyway', 'Cancel'])
    expect(proceed.asked[0]?.defaultId).toBe(1)
    expect(proceed.saves).toEqual([])

    const cancel = deps([1], [doc('a.md', 'wt')])
    await expect(confirmPermanentWorktreeDelete(cancel.unsaved, 'wt', true)).resolves.toBe(false)
    expect(cancel.saves).toEqual([])
  })

  it('asks whether to delete anyway when the renderer does not answer', async () => {
    const d = deps([1], null)
    await expect(confirmPermanentWorktreeDelete(d.unsaved, 'wt', true)).resolves.toBe(false)
    expect(d.asked[0]).toMatchObject({
      message: 'StewardX couldn’t check for unsaved changes. Delete this worktree anyway?',
      buttons: ['Delete', 'Cancel'],
    })
  })
})
