import { describe, expect, it } from 'vitest'
import {
  advanceBulk,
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
} from '../../src/shared/fileTabClose.ts'

const clean = () => false
const dirty = () => true

describe('requestClose', () => {
  it('closes a clean file immediately', () => {
    const result = requestClose(emptyCloseState, '/a.ts', false)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pendingClose).toBeNull()
  })

  it('asks for a dirty file instead of closing it', () => {
    const result = requestClose(emptyCloseState, '/a.ts', true)
    expect(result.toClose).toEqual([])
    expect(result.state.pendingClose).toBe('/a.ts')
  })

  it('ignores a second close while a confirm alert is pending', () => {
    const pending: CloseState = { ...emptyCloseState, pendingClose: '/a.ts' }
    const result = requestClose(pending, '/b.ts', false)
    expect(result.toClose).toEqual([])
    expect(result.state).toBe(pending)
  })

  it('ignores a second close while a save-conflict alert is pending', () => {
    const pending: CloseState = { ...emptyCloseState, pendingSaveConflict: '/a.ts' }
    const result = requestClose(pending, '/b.ts', false)
    expect(result.toClose).toEqual([])
    expect(result.state).toBe(pending)
  })
})

describe('requestCloseMany', () => {
  it('closes every clean file at once and queues the dirty ones', () => {
    const isDirty = (url: string) => url === '/b.ts' || url === '/d.ts'
    const result = requestCloseMany(emptyCloseState, ['/a.ts', '/b.ts', '/c.ts', '/d.ts'], isDirty)
    expect(result.toClose).toEqual(['/a.ts', '/c.ts'])
    expect(result.state.pendingClose).toBe('/b.ts')
    expect(result.state.pendingBulk).toEqual(['/d.ts'])
  })

  it('is ignored while an alert is already pending', () => {
    const pending: CloseState = { ...emptyCloseState, pendingClose: '/x.ts' }
    const result = requestCloseMany(pending, ['/a.ts'], clean)
    expect(result.toClose).toEqual([])
    expect(result.state).toBe(pending)
  })
})

describe('advanceBulk', () => {
  it('does nothing on an empty queue', () => {
    const result = advanceBulk(emptyCloseState, dirty)
    expect(result).toEqual({ state: emptyCloseState, toClose: [], reportFailure: null })
  })

  it('drops a queued file that is no longer dirty and moves to the next', () => {
    const state: CloseState = { ...emptyCloseState, pendingBulk: ['/a.ts', '/b.ts'] }
    const isDirty = (url: string) => url === '/b.ts'
    const result = advanceBulk(state, isDirty)
    expect(result.state.pendingClose).toBe('/b.ts')
    expect(result.state.pendingBulk).toEqual([])
  })

  it('empties the queue when nothing left is dirty', () => {
    const state: CloseState = { ...emptyCloseState, pendingBulk: ['/a.ts', '/b.ts'] }
    const result = advanceBulk(state, clean)
    expect(result.state.pendingBulk).toEqual([])
    expect(result.state.pendingClose).toBeNull()
  })
})

describe('the confirm-alert buttons', () => {
  it('saveAndClose written closes and advances the bulk queue', () => {
    const state: CloseState = { ...emptyCloseState, pendingClose: '/a.ts', pendingBulk: ['/b.ts'] }
    const result = saveAndClose(state, '/a.ts', 'written', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pendingClose).toBe('/b.ts')
  })

  it('saveAndClose conflict opens the save-conflict alert and leaves the tab open', () => {
    const state: CloseState = { ...emptyCloseState, pendingClose: '/a.ts' }
    const result = saveAndClose(state, '/a.ts', 'conflict', dirty)
    expect(result.toClose).toEqual([])
    expect(result.state.pendingSaveConflict).toBe('/a.ts')
    expect(result.state.pendingClose).toBeNull()
  })

  it('saveAndClose failed reports the failure and leaves the tab open and dirty', () => {
    const state: CloseState = { ...emptyCloseState, pendingClose: '/a.ts', pendingBulk: ['/b.ts'] }
    const result = saveAndClose(state, '/a.ts', 'failed', dirty)
    expect(result.toClose).toEqual([])
    expect(result.reportFailure).toBe('/a.ts')
    expect(result.state.pendingBulk).toEqual([])
    expect(result.state.pendingClose).toBeNull()
  })

  it('dontSaveAndClose closes and advances the bulk queue', () => {
    const state: CloseState = { ...emptyCloseState, pendingClose: '/a.ts', pendingBulk: ['/b.ts'] }
    const result = dontSaveAndClose(state, '/a.ts', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pendingClose).toBe('/b.ts')
  })

  it('cancelClose clears the pending confirm and abandons the whole bulk queue', () => {
    const state: CloseState = { ...emptyCloseState, pendingClose: '/a.ts', pendingBulk: ['/b.ts', '/c.ts'] }
    const result = cancelClose(state)
    expect(result.toClose).toEqual([])
    expect(result.state.pendingClose).toBeNull()
    expect(result.state.pendingBulk).toEqual([])
  })

  it('overwriteAndClose written closes and advances the bulk queue', () => {
    const state: CloseState = { ...emptyCloseState, pendingSaveConflict: '/a.ts', pendingBulk: ['/b.ts'] }
    const result = overwriteAndClose(state, '/a.ts', 'written', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pendingClose).toBe('/b.ts')
  })

  it('overwriteAndClose failed reports the failure and leaves the tab open', () => {
    const state: CloseState = { ...emptyCloseState, pendingSaveConflict: '/a.ts', pendingBulk: ['/b.ts'] }
    const result = overwriteAndClose(state, '/a.ts', 'failed', dirty)
    expect(result.toClose).toEqual([])
    expect(result.reportFailure).toBe('/a.ts')
    expect(result.state.pendingBulk).toEqual([])
  })

  it('discardChangesAndClose closes, dropping edits, and advances the bulk queue', () => {
    const state: CloseState = { ...emptyCloseState, pendingSaveConflict: '/a.ts', pendingBulk: ['/b.ts'] }
    const result = discardChangesAndClose(state, '/a.ts', dirty)
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state.pendingClose).toBe('/b.ts')
  })

  it('cancelSaveConflict clears the pending conflict and abandons the whole bulk queue', () => {
    const state: CloseState = { ...emptyCloseState, pendingSaveConflict: '/a.ts', pendingBulk: ['/b.ts'] }
    const result = cancelSaveConflict(state)
    expect(result.state.pendingSaveConflict).toBeNull()
    expect(result.state.pendingBulk).toEqual([])
  })
})
