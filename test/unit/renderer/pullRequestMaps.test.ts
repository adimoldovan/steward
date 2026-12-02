import { afterEach, describe, expect, it, vi } from 'vitest'
import { ciPollStore, pullRequestStore, PushedMapStore, viewerLoginStore } from '../../../src/renderer/pullRequestMaps.ts'
import { branchStore } from '../../../src/renderer/worktreeBranches.ts'

type Snapshot = Readonly<Record<string, string>>

function bridge(initial: () => Promise<Snapshot>) {
  const listeners = new Set<(map: Snapshot) => void>()
  const read = vi.fn(initial)
  const onChanged = vi.fn((cb: (map: Snapshot) => void) => {
    listeners.add(cb)
    return () => listeners.delete(cb)
  })
  return { read, onChanged, listeners, push: (map: Snapshot) => [...listeners].forEach((listener) => listener(map)) }
}

let stores: Array<{ dispose(): void }> = []

afterEach(() => {
  for (const store of stores) store.dispose()
  stores = []
  vi.unstubAllGlobals()
})

function newStore(b: ReturnType<typeof bridge>): PushedMapStore<Snapshot> {
  const store = new PushedMapStore<Snapshot>(b.read, b.onChanged, {})
  stores.push(store)
  return store
}

describe('PushedMapStore', () => {
  it('reads once at construction and tells subscribers the answer', async () => {
    const b = bridge(() => Promise.resolve({ w1: 'x' }))
    const store = newStore(b)
    const seen: Snapshot[] = []
    store.subscribe((map) => seen.push(map))
    await store.ready

    expect(b.read).toHaveBeenCalledOnce()
    expect(store.value).toEqual({ w1: 'x' })
    expect(seen).toEqual([{ w1: 'x' }])
  })

  it('adopts each push', async () => {
    const b = bridge(() => Promise.resolve({}))
    const store = newStore(b)
    await store.ready
    const seen: Snapshot[] = []
    store.subscribe((map) => seen.push(map))

    b.push({ w1: 'y' })

    expect(store.value).toEqual({ w1: 'y' })
    expect(seen).toEqual([{ w1: 'y' }])
  })

  it('keeps the empty map when the read fails', async () => {
    const store = newStore(bridge(() => Promise.reject(new Error('boom'))))
    await store.ready
    expect(store.value).toEqual({})
  })

  it('does not let a slow read overwrite a push that landed first', async () => {
    let resolve!: (map: Snapshot) => void
    const b = bridge(() => new Promise<Snapshot>((r) => (resolve = r)))
    const store = newStore(b)
    b.push({ w1: 'pushed' })
    resolve({ w1: 'stale' })
    await store.ready
    expect(store.value).toEqual({ w1: 'pushed' })
  })

  it('removes its listener on dispose', async () => {
    const b = bridge(() => Promise.resolve({}))
    const store = newStore(b)
    await store.ready
    store.dispose()

    expect(b.listeners.size).toBe(0)
    b.push({ w1: 'late' })
    expect(store.value).toEqual({})
  })
})

describe('the map stores', () => {
  it.each([
    ['pullRequestStore', pullRequestStore, 'pullRequests', 'onPullRequestsChanged'],
    ['ciPollStore', ciPollStore, 'ciPolls', 'onCIPollsChanged'],
    ['viewerLoginStore', viewerLoginStore, 'viewerLogins', 'onViewerLoginsChanged'],
    ['branchStore', branchStore, 'branches', 'onBranchesChanged'],
  ] as const)('%s reads %s and subscribes to %s', async (_name, create, read, onChanged) => {
    const b = bridge(() => Promise.resolve({ w1: 'from-read' }))
    vi.stubGlobal('steward', { workspaces: { [read]: b.read, [onChanged]: b.onChanged } })
    const store = create() as unknown as PushedMapStore<Snapshot>
    stores.push(store)
    await store.ready
    expect(store.value).toEqual({ w1: 'from-read' })

    b.push({ w1: 'pushed' })
    expect(store.value).toEqual({ w1: 'pushed' })
  })
})
