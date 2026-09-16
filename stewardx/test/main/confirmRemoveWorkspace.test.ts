import { describe, expect, it, vi } from 'vitest'
import { confirmRemoveWorkspace, removalMessage } from '../../src/main/confirmRemoveWorkspace.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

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

function fakeDialog(response: number) {
  return { showMessageBox: vi.fn().mockResolvedValue({ response }) }
}

function optionsOf(dialog: ReturnType<typeof fakeDialog>): {
  message: string
  detail: string
  buttons: string[]
  defaultId: number
  cancelId: number
} {
  const call = dialog.showMessageBox.mock.calls[0]!
  return call[call.length - 1] as ReturnType<typeof optionsOf>
}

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
  // The index the code treats as "do it" is 0, so the array's order is load-bearing: swap it and
  // Cancel performs the removal.
  it('puts Remove first and makes Cancel both the default and the escape', async () => {
    const dialog = fakeDialog(1)

    await confirmRemoveWorkspace(dialog, undefined, [workspace()], 'a')

    const options = optionsOf(dialog)
    expect(options.buttons).toEqual(['Remove', 'Cancel'])
    expect(options.buttons[options.defaultId]).toBe('Cancel')
    expect(options.buttons[options.cancelId]).toBe('Cancel')
    expect(options.detail).toBe(
      'This closes the running sessions and open tabs. The folders, files, and any git worktrees stay on disk.',
    )
  })

  it('answers true only for the Remove button', async () => {
    await expect(confirmRemoveWorkspace(fakeDialog(0), undefined, [workspace()], 'a')).resolves.toBe(true)
    await expect(confirmRemoveWorkspace(fakeDialog(1), undefined, [workspace()], 'a')).resolves.toBe(false)
  })

  it('asks nothing, and refuses, for a workspace that is no longer in the list', async () => {
    const dialog = fakeDialog(0)

    await expect(confirmRemoveWorkspace(dialog, undefined, [workspace()], 'gone')).resolves.toBe(false)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('shows the confirmation on the given window when one is passed', async () => {
    const dialog = fakeDialog(1)
    const window = {} as import('electron').BrowserWindow

    await confirmRemoveWorkspace(dialog, window, [workspace()], 'a')

    expect(dialog.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({ type: 'warning' }))
  })
})
