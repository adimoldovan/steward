import { describe, expect, it } from 'vitest'
import {
  cancelClose,
  cancelSaveConflict,
  discardChangesAndClose,
  dontSaveAndClose,
  emptyCloseState,
  overwriteAndClose,
  requestClose,
  requestCloseMany,
  saveAndClose,
  type CloseState,
} from '../../../src/shared/fileTabClose.ts'

const clean = () => false
const dirty = () => true

describe('requestClose', () => {
  it('closes a clean file immediately', () => {
    const result = requestClose(emptyCloseState, '/a.ts', false)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pending).toBeNull()
  })

  it('asks for a dirty file instead of closing it', () => {
    const result = requestClose(emptyCloseState, '/a.ts', true)
    expect(result.toClose).toEqual([])
    expect(result.state.pending).toEqual({ kind: 'close', url: '/a.ts' })
  })

  it('ignores a second close while a confirm alert is pending', () => {
    const pending: CloseState = { ...emptyCloseState, pending: { kind: 'close', url: '/a.ts' } }
    const result = requestClose(pending, '/b.ts', false)
    expect(result.toClose).toEqual([])
    expect(result.state).toBe(pending)
  })

  it('ignores a second close while a save-conflict alert is pending', () => {
    const pending: CloseState = { ...emptyCloseState, pending: { kind: 'saveConflict', url: '/a.ts' } }
    const result = requestClose(pending, '/b.ts', false)
    expect(result.toClose).toEqual([])
    expect(result.state).toBe(pending)
  })
})

describe('requestCloseMany', () => {
  it('closes every clean file at once and queues the dirty ones, prompting for the first', () => {
    const isDirty = (url: string) => url === '/b.ts' || url === '/d.ts'
    const result = requestCloseMany(emptyCloseState, ['/a.ts', '/b.ts', '/c.ts', '/d.ts'], isDirty)
    expect(result.toClose).toEqual(['/a.ts', '/c.ts'])
    expect(result.state.pending).toEqual({ kind: 'close', url: '/b.ts' })
    expect(result.state.pendingBulk).toEqual(['/d.ts'])
  })

  it('is ignored while an alert is already pending', () => {
    const pending: CloseState = { ...emptyCloseState, pending: { kind: 'close', url: '/x.ts' } }
    const result = requestCloseMany(pending, ['/a.ts'], clean)
    expect(result.toClose).toEqual([])
    expect(result.state).toBe(pending)
  })

  it('re-checks dirtiness on every pop, dropping a file that was saved or closed while queued', () => {
    const dirtyUrls = new Set(['/a.ts', '/b.ts', '/c.ts'])
    const isDirty = (url: string) => dirtyUrls.has(url)

    const started = requestCloseMany(emptyCloseState, ['/a.ts', '/b.ts', '/c.ts'], isDirty)
    expect(started.state.pending).toEqual({ kind: 'close', url: '/a.ts' })
    expect(started.state.pendingBulk).toEqual(['/b.ts', '/c.ts'])

    dirtyUrls.delete('/b.ts')
    const resolved = dontSaveAndClose(started.state, '/a.ts', isDirty)
    expect(resolved.toClose).toEqual(['/a.ts'])
    expect(resolved.state.pending).toEqual({ kind: 'close', url: '/c.ts' })
    expect(resolved.state.pendingBulk).toEqual([])
  })

  it('leaves the queue empty and pending null once the last entry is resolved', () => {
    const started = requestCloseMany(emptyCloseState, ['/a.ts'], dirty)
    const resolved = dontSaveAndClose(started.state, '/a.ts', dirty)
    expect(resolved.state.pending).toBeNull()
    expect(resolved.state.pendingBulk).toEqual([])
  })

  it('drains a multi-item queue to empty when every remaining entry comes back clean', () => {
    const dirtyUrls = new Set(['/a.ts', '/b.ts', '/c.ts'])
    const isDirty = (url: string) => dirtyUrls.has(url)

    const started = requestCloseMany(emptyCloseState, ['/x.ts', '/a.ts', '/b.ts', '/c.ts'], isDirty)
    expect(started.toClose).toEqual(['/x.ts'])
    expect(started.state.pending).toEqual({ kind: 'close', url: '/a.ts' })
    expect(started.state.pendingBulk).toEqual(['/b.ts', '/c.ts'])

    dirtyUrls.delete('/b.ts')
    dirtyUrls.delete('/c.ts')

    const resolved = dontSaveAndClose(started.state, '/a.ts', isDirty)
    expect(resolved.toClose).toEqual(['/a.ts'])
    expect(resolved.state.pending).toBeNull()
    expect(resolved.state.pendingBulk).toEqual([])
  })
})

describe('the confirm-alert buttons', () => {
  it('saveAndClose written closes and advances the bulk queue', () => {
    const state: CloseState = { pending: { kind: 'close', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = saveAndClose(state, '/a.ts', 'written', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pending).toEqual({ kind: 'close', url: '/b.ts' })
  })

  it('saveAndClose conflict opens the save-conflict alert, leaves the tab open, and does not touch the bulk queue', () => {
    const state: CloseState = { pending: { kind: 'close', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = saveAndClose(state, '/a.ts', 'conflict', dirty)
    expect(result.toClose).toEqual([])
    expect(result.state.pending).toEqual({ kind: 'saveConflict', url: '/a.ts' })
    expect(result.state.pendingBulk).toEqual(['/b.ts'])
  })

  it('saveAndClose failed reports the failure and leaves the tab open and dirty', () => {
    const state: CloseState = { pending: { kind: 'close', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = saveAndClose(state, '/a.ts', 'failed', dirty)
    expect(result.toClose).toEqual([])
    expect(result.reportFailure).toBe('/a.ts')
    expect(result.state.pendingBulk).toEqual([])
    expect(result.state.pending).toBeNull()
  })

  it('dontSaveAndClose closes and advances the bulk queue', () => {
    const state: CloseState = { pending: { kind: 'close', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = dontSaveAndClose(state, '/a.ts', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pending).toEqual({ kind: 'close', url: '/b.ts' })
  })

  it('cancelClose clears the pending confirm and abandons the whole bulk queue', () => {
    const state: CloseState = { pending: { kind: 'close', url: '/a.ts' }, pendingBulk: ['/b.ts', '/c.ts'] }
    const result = cancelClose(state)
    expect(result.toClose).toEqual([])
    expect(result.state.pending).toBeNull()
    expect(result.state.pendingBulk).toEqual([])
  })

  it('overwriteAndClose written closes and advances the bulk queue', () => {
    const state: CloseState = { pending: { kind: 'saveConflict', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = overwriteAndClose(state, '/a.ts', 'written', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pending).toEqual({ kind: 'close', url: '/b.ts' })
  })

  it('overwriteAndClose failed reports the failure, clears the conflict alert, and leaves the tab open', () => {
    const state: CloseState = { pending: { kind: 'saveConflict', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = overwriteAndClose(state, '/a.ts', 'failed', dirty)
    expect(result.toClose).toEqual([])
    expect(result.reportFailure).toBe('/a.ts')
    expect(result.state.pendingBulk).toEqual([])
    expect(result.state.pending).toBeNull()

    // Regression: requestClose used to be ignored forever after this, since the conflict alert
    // never cleared on a failed overwrite.
    const after = requestClose(result.state, '/c.ts', false)
    expect(after.toClose).toEqual(['/c.ts'])
  })

  it('discardChangesAndClose closes, dropping edits, and advances the bulk queue', () => {
    const state: CloseState = { pending: { kind: 'saveConflict', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = discardChangesAndClose(state, '/a.ts', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pending).toEqual({ kind: 'close', url: '/b.ts' })
  })

  it('cancelSaveConflict clears the pending conflict and abandons the whole bulk queue', () => {
    const state: CloseState = { pending: { kind: 'saveConflict', url: '/a.ts' }, pendingBulk: ['/b.ts'] }
    const result = cancelSaveConflict(state)
    expect(result.state.pending).toBeNull()
    expect(result.state.pendingBulk).toEqual([])
  })
})
