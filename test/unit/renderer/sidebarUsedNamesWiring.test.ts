import { afterEach, describe, expect, it, vi } from 'vitest'

// Mocks `openNewWorktreeSheet` to capture the options the sidebar's production call site passes.
// A `.then((n) => new Set(n ?? []))` adapter there would turn `null` ("could not tell") into an
// empty set, and no other test can tell the two apart.
const { openSpy } = vi.hoisted(() => ({ openSpy: vi.fn((_options: unknown) => () => {}) }))
vi.mock('../../../src/renderer/newWorktreeSheet.ts', () => ({ openNewWorktreeSheet: openSpy }))

import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import type { NewWorktreeSheetOptions } from '../../../src/renderer/newWorktreeSheet.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { getByRole } from '../helpers/query.ts'

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'steward', path: '~/code/steward', ...overrides })
}

interface Extra {
  readonly workspace?: Partial<Workspace>
  readonly gitRepos?: string[]
  readonly create?: StewardApi['worktrees']['create']
  readonly remoteLists?: Partial<StewardApi['remoteLists']>
  readonly linear?: Partial<StewardApi['linear']>
}

function stubApi(usedNames: () => Promise<string[] | null>, extra: Extra = {}): StewardApi {
  return stubStewardApi({
    workspaces: {
      read: () => Promise.resolve({ ok: true, workspaces: [workspace(extra.workspace)] }),
      gitRepos: () => Promise.resolve(extra.gitRepos ?? []),
    },
    worktrees: {
      usedNames,
      ...(extra.create && { create: extra.create }),
    },
    remoteLists: extra.remoteLists ?? {},
    linear: extra.linear ?? {},
  })
}

const stores: GitRepoIDStore[] = []

afterEach(() => {
  openSpy.mockClear()
  for (const store of stores.splice(0)) store.dispose()
  vi.unstubAllGlobals()
})

async function openSheetWith(usedNames: () => Promise<string[] | null>, extra: Extra = {}): Promise<NewWorktreeSheetOptions> {
  vi.stubGlobal('steward', stubApi(usedNames, extra))
  const store = new GitRepoIDStore()
  stores.push(store)
  const sidebar = new SidebarView(() => {}, store)
  await sidebar.ready
  await new Promise((resolve) => setTimeout(resolve, 0))
  getByRole(sidebar.el, 'button', { name: 'Add worktree' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(openSpy).toHaveBeenCalledTimes(1)
  return openSpy.mock.calls[0]![0] as NewWorktreeSheetOptions
}

describe('the New Worktree sheet’s loadUsedNames wiring', () => {
  it.each([
    [null, null],
    [['main', 'dev'], new Set(['main', 'dev'])],
  ])('resolves %j from worktrees.usedNames as %j', async (answer, expected) => {
    const options = await openSheetWith(() => Promise.resolve(answer))
    await expect(options.loadUsedNames()).resolves.toEqual(expected)
  })
})

const noNames = () => Promise.resolve([])

describe('the New Worktree sheet’s source tabs wiring', () => {
  it('offers Issues and Pull Requests for a repo with both on, reading them by workspace id', async () => {
    const pullRequests = vi.fn((_id: string) => Promise.resolve({ status: 'ok' as const, items: [] }))
    const searchPullRequests = vi.fn((_id: string, _query: string) => Promise.resolve({ status: 'ok' as const, items: [] }))
    const options = await openSheetWith(noNames, { gitRepos: ['a'], remoteLists: { pullRequests, searchPullRequests } })
    expect(options.isPlainWorktree).toBe(false)
    expect(options.showsIssues).toBe(true)
    expect(options.showsPullRequests).toBe(true)
    expect(options.issueSource.presentation.title).toBe('Issues')
    await options.loadPullRequests()
    await options.searchPullRequests("it's")
    expect(pullRequests).toHaveBeenCalledWith('a')
    expect(searchPullRequests).toHaveBeenCalledWith('a', "it's")
  })

  it('turns the Issue tab off with the Issues pane, and the Pull Request tab off for the none filter', async () => {
    const options = await openSheetWith(noNames, { gitRepos: ['a'], workspace: { issuesEnabled: false, pullRequestsFilter: 'noPullRequests' } })
    expect(options.showsIssues).toBe(false)
    expect(options.showsPullRequests).toBe(false)
  })

  it('drops a GitHub Issue tab for a non-git workspace but keeps a Fizzy one', async () => {
    expect((await openSheetWith(noNames)).showsIssues).toBe(false)
    openSpy.mockClear()
    const fizzy = await openSheetWith(noNames, { workspace: { issueSource: 'fizzy', fizzyBoardID: 'b1' } })
    expect(fizzy.isPlainWorktree).toBe(true)
    expect(fizzy.showsIssues).toBe(true)
    expect(fizzy.issueSource.presentation.title).toBe('Cards')
  })

  it('passes the Linear calls straight to the bridge', async () => {
    const keyStatus = vi.fn(() => Promise.resolve('denied' as const))
    const saveKey = vi.fn((_key: string) => Promise.resolve(true))
    const lookUp = vi.fn((_identifier: string) => Promise.resolve(null))
    const options = await openSheetWith(noNames, { linear: { keyStatus, saveKey, lookUp } })
    expect(await options.linearKeyStatus()).toBe('denied')
    expect(await options.saveLinearKey('lin_api_x')).toBe(true)
    await options.lookUpLinearIssue('ENG-1')
    expect(saveKey).toHaveBeenCalledWith('lin_api_x')
    expect(lookUp).toHaveBeenCalledWith('ENG-1')
  })

  // A failed checkout comes back through the flows' error queue, which sidebar.test.ts renders.
  it("sends a Pull Request tab's Create to worktrees.create", async () => {
    const create = vi.fn((_parentID: string, _source: unknown, _folder: string) => Promise.resolve<string | null>(null))
    const options = await openSheetWith(noNames, { gitRepos: ['a'], create })
    options.onCreate({ kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '')
    expect(create).toHaveBeenCalledWith('a', { kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '')
  })
})
