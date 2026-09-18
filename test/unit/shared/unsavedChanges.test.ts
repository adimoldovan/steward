import { describe, expect, it } from 'vitest'
import { saveAll, type ConflictChoice, type DirtyDocument, type SaveAttempt } from '../../../src/shared/unsavedChanges.ts'

function doc(name: string): DirtyDocument {
  return { path: `/root/${name}`, name, workspaceID: 'w1' }
}

/**
 * A disk and the buffers over it: `conflicts` names the files changed under their buffer, `fails`
 * the ones whose write throws. A forced write skips the conflict check, as `files:write` does.
 */
function disk(options: { conflicts?: string[]; fails?: Record<string, string> } = {}) {
  const written: string[] = []
  const forced: string[] = []
  const save = async (document: DirtyDocument, force: boolean): Promise<SaveAttempt> => {
    const reason = options.fails?.[document.name]
    if (reason !== undefined) return { outcome: 'failed', reason }
    if (!force && options.conflicts?.includes(document.name) === true) return { outcome: 'conflict' }
    ;(force ? forced : written).push(document.name)
    return { outcome: 'written' }
  }
  return { written, forced, save }
}

function answer(choice: ConflictChoice) {
  const asked: string[] = []
  return { asked, resolve: async (document: DirtyDocument) => (asked.push(document.name), choice) }
}

describe('saveAll', () => {
  it('returns the failed writes with their reasons, and nothing on success, never cancelled without a conflict', async () => {
    const failing = disk({ fails: { 'b.md': 'EACCES: permission denied' } })
    expect(await saveAll([doc('a.md'), doc('b.md')], failing.save, answer('cancel').resolve)).toEqual({
      cancelled: false,
      failed: [{ name: 'b.md', reason: 'EACCES: permission denied' }],
    })
    expect(failing.written).toEqual(['a.md'])

    const clean = disk()
    expect(await saveAll([doc('a.md')], clean.save, answer('cancel').resolve)).toEqual({ cancelled: false, failed: [] })
  })

  it('stops on a cancelled conflict: nothing forced, and no later file written', async () => {
    const target = disk({ conflicts: ['a.md'] })
    const conflict = answer('cancel')
    expect(await saveAll([doc('a.md'), doc('b.md')], target.save, conflict.resolve)).toEqual({ cancelled: true, failed: [] })
    expect(conflict.asked).toEqual(['a.md'])
    expect(target.forced).toEqual([])
    expect(target.written).toEqual([])
  })

  it('force-writes on Overwrite and goes on', async () => {
    const target = disk({ conflicts: ['a.md'] })
    expect(await saveAll([doc('a.md'), doc('b.md')], target.save, answer('overwrite').resolve)).toEqual({
      cancelled: false,
      failed: [],
    })
    expect(target.forced).toEqual(['a.md'])
    expect(target.written).toEqual(['b.md'])
  })

  it('leaves the disk alone on Keep Disk Version and goes on', async () => {
    const target = disk({ conflicts: ['a.md'] })
    expect(await saveAll([doc('a.md'), doc('b.md')], target.save, answer('keepDisk').resolve)).toEqual({
      cancelled: false,
      failed: [],
    })
    expect(target.forced).toEqual([])
    expect(target.written).toEqual(['b.md'])
  })

  it('keeps an earlier failure when a later conflict is cancelled', async () => {
    const target = disk({ fails: { 'a.md': 'ENOSPC: no space left on device' }, conflicts: ['b.md'] })
    expect(await saveAll([doc('a.md'), doc('b.md')], target.save, answer('cancel').resolve)).toEqual({
      cancelled: true,
      failed: [{ name: 'a.md', reason: 'ENOSPC: no space left on device' }],
    })
  })
})
