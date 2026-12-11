import { afterEach, describe, expect, it, vi } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { Mutation } from '../../../src/shared/workspaceMutate.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { getByRole, queryAllByRole } from '../helpers/query.ts'
import { workspace } from '../helpers/workspace.ts'

/** `SidebarView.offerUnpark`: what typing into a parked workspace's terminal asks. */

let mutations: Mutation[] = []
const cleanups: Array<() => void> = []

async function sidebarFor(workspaces: Workspace[]): Promise<SidebarView> {
  mutations = []
  vi.stubGlobal(
    'steward',
    stubStewardApi({
      workspaces: {
        read: () => Promise.resolve({ ok: true, workspaces }),
        mutate: (mutation) => {
          mutations.push(mutation)
          return Promise.resolve({ outcome: 'written' })
        },
      },
    }),
  )
  const store = new GitRepoIDStore()
  const sidebar = new SidebarView(() => {}, store)
  cleanups.push(() => sidebar.dispose(), () => store.dispose())
  await sidebar.ready
  return sidebar
}

function prompt(sidebar: SidebarView): HTMLElement | null {
  return queryAllByRole(sidebar.el, 'alertdialog').find((el) => el.textContent?.includes('Unpark')) ?? null
}

function answer(sidebar: SidebarView, label: 'Unpark' | 'Keep Parked'): void {
  getByRole(prompt(sidebar)!, 'button', { name: label }).click()
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.unstubAllGlobals()
})

describe('SidebarView.offerUnpark', () => {
  it('asks once per selection, and again after the selection changes', async () => {
    const sidebar = await sidebarFor([workspace({ id: 'a', name: 'frontend', parked: true }), workspace({ id: 'b', name: 'docs' })])
    sidebar.open('a')

    sidebar.offerUnpark('a')
    expect(prompt(sidebar)?.textContent).toContain('Unpark “frontend”?')
    answer(sidebar, 'Keep Parked')
    expect(prompt(sidebar)).toBeNull()

    // A list reload, as any `workspaces.json` write sends, is no reason to ask again.
    await sidebar.load()
    sidebar.offerUnpark('a')
    expect(prompt(sidebar)).toBeNull()
    expect(mutations).toEqual([])

    sidebar.open('b')
    sidebar.open('a')
    sidebar.offerUnpark('a')
    expect(prompt(sidebar)).not.toBeNull()
    answer(sidebar, 'Unpark')
    expect(mutations).toEqual([{ op: 'setParked', id: 'a', parked: false }])
  })

  it('asks a worktree of a parked workspace to unpark the workspace, and asks nothing when neither is parked', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'docs-site', parked: true }),
      workspace({ id: 'a1', name: 'fix-nav', parentID: 'a' }),
      workspace({ id: 'b', name: 'scratch' }),
      workspace({ id: 'b1', name: 'spike', parentID: 'b' }),
    ])

    sidebar.open('b1')
    sidebar.offerUnpark('b1')
    expect(prompt(sidebar)).toBeNull()

    sidebar.open('a1')
    sidebar.offerUnpark('a1')
    expect(prompt(sidebar)?.textContent).toContain('Unpark “docs-site”?')
    answer(sidebar, 'Unpark')
    expect(mutations).toEqual([{ op: 'setParked', id: 'a', parked: false }])
  })

  it('asks nothing in a permanent worktree of a parked workspace', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'docs-site', parked: true }),
      workspace({ id: 'a1', name: 'fix-nav', parentID: 'a', permanent: true }),
      workspace({ id: 'a2', name: 'spike', parentID: 'a' }),
    ])

    sidebar.open('a1')
    sidebar.offerUnpark('a1')
    expect(prompt(sidebar)).toBeNull()

    sidebar.open('a2')
    sidebar.offerUnpark('a2')
    expect(prompt(sidebar)?.textContent).toContain('Unpark “docs-site”?')
  })
})
