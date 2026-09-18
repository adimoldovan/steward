import { afterEach, describe, expect, it, vi } from 'vitest'
import { BranchStore } from '../../../src/renderer/worktreeBranches.ts'
import type { BranchMap } from '../../../src/shared/worktreeBranches.ts'

interface Stubs {
  map: BranchMap
  callCount: number
  pushed?: Set<(map: BranchMap) => void>
}

function stubBridge(stubs: Stubs) {
  return {
    branches: () => {
      stubs.callCount += 1
      return Promise.resolve(stubs.map)
    },
    onBranchesChanged: (cb: (map: BranchMap) => void) => {
      const listeners = (stubs.pushed ??= new Set())
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
  }
}

function push(stubs: Stubs, map: BranchMap): void {
  for (const listener of [...(stubs.pushed ?? [])]) listener(map)
}

let stores: BranchStore[] = []

function newStore(): BranchStore {
  const store = new BranchStore()
  stores.push(store)
  return store
}

afterEach(() => {
  for (const store of stores) store.dispose()
  stores = []
  vi.unstubAllGlobals()
})

describe('BranchStore', () => {
  it('loads the map once at construction and exposes it via `branches`', async () => {
    const stubs: Stubs = { map: { w1: 'main' }, callCount: 0 }
    vi.stubGlobal('stewardx', { workspaces: stubBridge(stubs) })
    const store = newStore()
    await store.ready

    expect(store.branches).toEqual({ w1: 'main' })
    expect(stubs.callCount).toBe(1)
  })

  it('adopts a later push, not the answer already loaded at subscribe time', async () => {
    const stubs: Stubs = { map: { w1: 'main' }, callCount: 0 }
    vi.stubGlobal('stewardx', { workspaces: stubBridge(stubs) })
    const store = newStore()
    await store.ready

    const seen: BranchMap[] = []
    store.subscribe((map) => seen.push(map))
    expect(seen).toEqual([])

    push(stubs, { w1: 'renamed' })

    expect(seen).toEqual([{ w1: 'renamed' }])
    expect(store.branches).toEqual({ w1: 'renamed' })
  })

  it('keeps the previous answer when the initial read fails', async () => {
    const stubs: Stubs = { map: {}, callCount: 0 }
    vi.stubGlobal('stewardx', {
      workspaces: {
        branches: () => Promise.reject(new Error('boom')),
        onBranchesChanged: stubBridge(stubs).onBranchesChanged,
      },
    })
    const store = newStore()
    await store.ready

    expect(store.branches).toEqual({})
  })

  it('does not let a slow initial read overwrite a push that arrived first', async () => {
    const stubs: Stubs = { map: { w1: 'stale-initial' }, callCount: 0 }
    let resolveInitial!: (map: BranchMap) => void
    vi.stubGlobal('stewardx', {
      workspaces: {
        branches: () => new Promise<BranchMap>((resolve) => (resolveInitial = resolve)),
        onBranchesChanged: stubBridge(stubs).onBranchesChanged,
      },
    })
    const store = newStore()
    push(stubs, { w1: 'fresh-push' })
    resolveInitial(stubs.map)
    await store.ready

    expect(store.branches).toEqual({ w1: 'fresh-push' })
  })

  it('stops receiving pushes once disposed', async () => {
    const stubs: Stubs = { map: {}, callCount: 0 }
    vi.stubGlobal('stewardx', { workspaces: stubBridge(stubs) })
    const store = newStore()
    await store.ready
    store.dispose()

    push(stubs, { w1: 'main' })

    expect(store.branches).toEqual({})
  })
})
