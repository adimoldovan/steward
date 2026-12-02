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

  it.each([
    ['requestClose', 'close'],
    ['requestClose', 'saveConflict'],
    ['requestCloseMany', 'close'],
  ] as const)('%s is ignored while a %s alert is pending', (fn, kind) => {
    const pending: CloseState = { ...emptyCloseState, pending: { kind, url: '/a.ts' } }
    const result = fn === 'requestClose' ? requestClose(pending, '/b.ts', false) : requestCloseMany(pending, ['/b.ts'], () => false)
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

  it('re-checks dirtiness on every pop, dropping files saved while queued, until the queue drains', () => {
    const dirtyUrls = new Set(['/a.ts', '/b.ts', '/c.ts', '/d.ts'])
    const isDirty = (url: string) => dirtyUrls.has(url)
    const started = requestCloseMany(emptyCloseState, ['/a.ts', '/b.ts', '/c.ts', '/d.ts'], isDirty)

    dirtyUrls.delete('/b.ts')
    const second = dontSaveAndClose(started.state, '/a.ts', isDirty)
    expect(second.toClose).toEqual(['/a.ts'])
    expect(second.state.pending).toEqual({ kind: 'close', url: '/c.ts' })
    expect(second.state.pendingBulk).toEqual(['/d.ts'])

    dirtyUrls.delete('/d.ts')
    const done = dontSaveAndClose(second.state, '/c.ts', isDirty)
    expect(done.toClose).toEqual(['/c.ts'])
    expect(done.state).toEqual(emptyCloseState)
  })
})

describe('the confirm-alert buttons', () => {
  const closeAlert: CloseState = { pending: { kind: 'close', url: '/a.ts' }, pendingBulk: ['/b.ts', '/c.ts'] }
  const conflictAlert: CloseState = { pending: { kind: 'saveConflict', url: '/a.ts' }, pendingBulk: ['/b.ts', '/c.ts'] }

  it.each([
    ['Save (written)', () => saveAndClose(closeAlert, '/a.ts', 'written', dirty)],
    ["Don't Save", () => dontSaveAndClose(closeAlert, '/a.ts', dirty)],
    ['Overwrite (written)', () => overwriteAndClose(conflictAlert, '/a.ts', 'written', dirty)],
    ['Keep Disk Version', () => discardChangesAndClose(conflictAlert, '/a.ts', dirty)],
  ])('%s closes the file and advances the bulk queue', (_name, press) => {
    const result = press()
    expect(result.toClose).toEqual(['/a.ts'])
    expect(result.state).toEqual({ pending: { kind: 'close', url: '/b.ts' }, pendingBulk: ['/c.ts'] })
  })

  it.each([
    ['Cancel on the close alert', () => cancelClose(closeAlert)],
    ['Cancel on the conflict alert', () => cancelSaveConflict(conflictAlert)],
  ])('%s closes nothing and abandons the whole bulk queue', (_name, press) => {
    const result = press()
    expect(result.toClose).toEqual([])
    expect(result.state).toEqual(emptyCloseState)
  })

  it('Save (conflict) opens the save-conflict alert, leaves the tab open, and keeps the bulk queue', () => {
    const result = saveAndClose(closeAlert, '/a.ts', 'conflict', dirty)
    expect(result.toClose).toEqual([])
    expect(result.state).toEqual({ pending: { kind: 'saveConflict', url: '/a.ts' }, pendingBulk: ['/b.ts', '/c.ts'] })
  })

  it.each([
    ['Save', () => saveAndClose(closeAlert, '/a.ts', 'failed', dirty)],
    ['Overwrite', () => overwriteAndClose(conflictAlert, '/a.ts', 'failed', dirty)],
  ])('a failed %s reports the failure, leaves the tab open, and clears the alert', (_name, press) => {
    const result = press()
    expect(result.toClose).toEqual([])
    expect(result.reportFailure).toBe('/a.ts')
    expect(result.state).toEqual(emptyCloseState)
    expect(requestClose(result.state, '/c.ts', false).toClose).toEqual(['/c.ts'])
  })
})
