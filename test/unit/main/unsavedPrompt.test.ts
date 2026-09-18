import type { MessageBoxOptions } from 'electron'
import { describe, expect, it } from 'vitest'
import {
  confirmDiscarding,
  messageText,
  presentUnsaved,
  QUIT_CONSEQUENCE,
  reportSaveFailures,
  saveButtonTitle,
  saveFailureInformativeText,
  saveFailureMessageText,
} from '../../../src/main/unsavedPrompt.ts'
import type { DirtyDocument, SaveDocumentsResult, SaveFailure } from '../../../src/shared/unsavedChanges.ts'

function doc(name: string): DirtyDocument {
  return { path: `/root/${name}`, name, workspaceID: 'w1' }
}

/** The decision core's collaborators, each recording that it ran. */
function flow(choice: 'saveAll' | 'discard' | 'cancel', result: SaveDocumentsResult = { cancelled: false, failed: [] }) {
  const calls = { presented: 0, saved: [] as DirtyDocument[][], reported: [] as SaveFailure[][] }
  return {
    calls,
    present: async () => {
      calls.presented += 1
      return choice
    },
    saveAll: async (documents: readonly DirtyDocument[]) => {
      calls.saved.push([...documents])
      return result
    },
    onSaveFailure: async (failures: readonly SaveFailure[]) => {
      calls.reported.push([...failures])
    },
  }
}

describe('confirmDiscarding', () => {
  it('proceeds without asking when nothing is dirty', async () => {
    const f = flow('cancel')
    expect(await confirmDiscarding({ dirtyDocuments: [], ...f })).toBe(true)
    expect(f.calls.presented).toBe(0)
  })

  it('does not proceed on Cancel, and saves nothing', async () => {
    const f = flow('cancel')
    expect(await confirmDiscarding({ dirtyDocuments: [doc('a.txt')], ...f })).toBe(false)
    expect(f.calls.saved).toEqual([])
  })

  it('proceeds on Don’t Save, and saves nothing', async () => {
    const f = flow('discard')
    expect(await confirmDiscarding({ dirtyDocuments: [doc('a.txt')], ...f })).toBe(true)
    expect(f.calls.saved).toEqual([])
  })

  it('saves every document on Save All, then proceeds with no failure report', async () => {
    const f = flow('saveAll')
    expect(await confirmDiscarding({ dirtyDocuments: [doc('a.txt'), doc('b.txt')], ...f })).toBe(true)
    expect(f.calls.saved).toEqual([[doc('a.txt'), doc('b.txt')]])
    expect(f.calls.reported).toEqual([])
  })

  it('does not proceed when a write failed, and reports it', async () => {
    const failed = [{ name: 'a.txt', reason: 'EACCES: permission denied' }]
    const f = flow('saveAll', { cancelled: false, failed })
    expect(await confirmDiscarding({ dirtyDocuments: [doc('a.txt')], ...f })).toBe(false)
    expect(f.calls.reported).toEqual([failed])
  })

  it('does not proceed on a cancelled conflict, and still reports an earlier failure', async () => {
    const failed = [{ name: 'a.txt', reason: 'ENOSPC: no space left on device' }]
    const f = flow('saveAll', { cancelled: true, failed })
    expect(await confirmDiscarding({ dirtyDocuments: [doc('a.txt'), doc('b.txt')], ...f })).toBe(false)
    expect(f.calls.reported).toEqual([failed])

    const quiet = flow('saveAll', { cancelled: true, failed: [] })
    expect(await confirmDiscarding({ dirtyDocuments: [doc('a.txt')], ...quiet })).toBe(false)
    expect(quiet.calls.reported).toEqual([])
  })
})

describe('the wording', () => {
  it('names one file and counts several, with the action in the plural title', () => {
    expect(messageText([doc('Notes.md')], 'quitting')).toBe('Do you want to save the changes you made to Notes.md?')
    expect(saveButtonTitle([doc('Notes.md')])).toBe('Save')
    expect(messageText([doc('Notes.md'), doc('Other.md')], 'quitting')).toBe(
      'You have unsaved changes in 2 files. Do you want to save them before quitting?',
    )
    expect(messageText([doc('Notes.md'), doc('Other.md')], 'deleting')).toBe(
      'You have unsaved changes in 2 files. Do you want to save them before deleting?',
    )
    expect(saveButtonTitle([doc('Notes.md'), doc('Other.md')])).toBe('Save All')
  })

  it('names the file and the reason for one failure', () => {
    const failures = [{ name: 'Notes.md', reason: 'EACCES: permission denied' }]
    expect(saveFailureMessageText(failures)).toBe('Couldn’t save “Notes.md”.')
    expect(saveFailureInformativeText(failures, 'Quitting was cancelled.')).toBe(
      'EACCES: permission denied. Quitting was cancelled. Notes.md still has unsaved edits.',
    )
  })

  it('does not add a second period to a reason that already ends a sentence', () => {
    const failures = [{ name: 'Notes.md', reason: 'The disk is full (error 28.)' }]
    expect(saveFailureInformativeText(failures, 'Quitting was cancelled.')).toBe(
      'The disk is full (error 28.) Quitting was cancelled. Notes.md still has unsaved edits.',
    )
  })

  it('counts several failures and leads with the reason they share', () => {
    const failures = [
      { name: 'a.md', reason: 'ENOSPC: no space left on device' },
      { name: 'b.md', reason: 'ENOSPC: no space left on device' },
    ]
    expect(saveFailureMessageText(failures)).toBe('Couldn’t save 2 files.')
    expect(saveFailureInformativeText(failures, 'Quitting was cancelled.')).toBe(
      'ENOSPC: no space left on device. Quitting was cancelled. These files still have unsaved edits: a.md, b.md.',
    )
  })

  it('leads with no reason when the failures share an empty one', () => {
    const failures = [
      { name: 'a.md', reason: '' },
      { name: 'b.md', reason: '' },
    ]
    expect(saveFailureInformativeText(failures, 'Quitting was cancelled.')).toBe(
      'Quitting was cancelled. These files still have unsaved edits: a.md, b.md.',
    )
  })

  it('leads with no reason when several failures disagree', () => {
    const failures = [
      { name: 'a.md', reason: 'ENOSPC: no space left on device' },
      { name: 'b.md', reason: 'EACCES: permission denied' },
    ]
    expect(saveFailureInformativeText(failures, 'Quitting was cancelled.')).toBe(
      'Quitting was cancelled. These files still have unsaved edits: a.md, b.md.',
    )
  })
})

describe('the dialogs', () => {
  function asking(response: number) {
    const asked: MessageBoxOptions[] = []
    return { asked, ask: async (options: MessageBoxOptions) => (asked.push(options), response) }
  }

  it('asks Save / Cancel / Don’t Save, with Save the default and Cancel the escape', async () => {
    const a = asking(0)
    expect(await presentUnsaved(a.ask, [doc('Notes.md')], 'quitting')).toBe('saveAll')
    expect(a.asked).toEqual([
      {
        type: 'warning',
        message: 'Do you want to save the changes you made to Notes.md?',
        detail: 'Your changes will be lost if you don’t save them.',
        buttons: ['Save', 'Cancel', 'Don’t Save'],
        defaultId: 0,
        cancelId: 1,
      },
    ])
    expect(await presentUnsaved(asking(1).ask, [doc('Notes.md')], 'quitting')).toBe('cancel')
    expect(await presentUnsaved(asking(2).ask, [doc('Notes.md')], 'quitting')).toBe('discard')
  })

  it('reads a button index it does not know as Cancel, never as Don’t Save', async () => {
    expect(await presentUnsaved(asking(3).ask, [doc('Notes.md')], 'quitting')).toBe('cancel')
    expect(await presentUnsaved(asking(-1).ask, [doc('Notes.md')], 'quitting')).toBe('cancel')
  })

  it('uses the delete body when deleting', async () => {
    const a = asking(1)
    await presentUnsaved(a.ask, [doc('a.md'), doc('b.md')], 'deleting')
    expect(a.asked[0]?.detail).toBe('Deleting the workspace will discard your changes if you don’t save them.')
    expect(a.asked[0]?.buttons).toEqual(['Save All', 'Cancel', 'Don’t Save'])
  })

  it('reports failures with one OK button, and asks nothing when there are none', async () => {
    const a = asking(0)
    await reportSaveFailures(a.ask, [], QUIT_CONSEQUENCE)
    expect(a.asked).toEqual([])
    await reportSaveFailures(a.ask, [{ name: 'a.md', reason: 'EACCES: permission denied' }], QUIT_CONSEQUENCE)
    expect(a.asked).toEqual([
      {
        type: 'warning',
        message: 'Couldn’t save “a.md”.',
        detail: 'EACCES: permission denied. Quitting was cancelled so your changes aren’t lost. a.md still has unsaved edits.',
        buttons: ['OK'],
      },
    ])
  })
})
