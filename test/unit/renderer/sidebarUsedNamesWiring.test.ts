import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The sheet's own `loadUsedNames` type (`NewWorktreeSheetOptions`) is
 * `() => Promise<UsedNames>`, so `null` — "could not tell" — has a legal place to go, with no
 * promise that never settles standing in for it. That type is gated by `newWorktreeSheet.test.ts`;
 * what's missing is proof the *production* call site actually hands the sheet that value, rather
 * than collapsing it into an asserted-empty `Set` before the sheet ever sees it. Proven by mocking
 * `openNewWorktreeSheet` itself, capturing the `loadUsedNames` the sidebar passes it, and calling
 * that function directly — the naive `.then((n) => new Set(n ?? []))` adapter this guards against
 * left every other test in the suite green (it round-trips through `classifyWorktreeName`, which
 * cannot tell `null` from an empty `Set` apart).
 */
const { openSpy } = vi.hoisted(() => ({ openSpy: vi.fn((_options: unknown) => () => {}) }))
vi.mock('../../../src/renderer/newWorktreeSheet.ts', () => ({ openNewWorktreeSheet: openSpy }))

import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import type { NewWorktreeSheetOptions } from '../../../src/renderer/newWorktreeSheet.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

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
    parked: false,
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

interface Extra {
  readonly workspace?: Partial<Workspace>
  readonly gitRepos?: string[]
  readonly create?: StewardApi['worktrees']['create']
  readonly onStateChanged?: StewardApi['worktrees']['onStateChanged']
  readonly remoteLists?: Partial<StewardApi['remoteLists']>
  readonly linear?: Partial<StewardApi['linear']>
}

function stubApi(usedNames: () => Promise<string[] | null>, extra: Extra = {}): StewardApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => Promise.resolve({ ok: true, workspaces: [workspace(extra.workspace)] }),
      gitRepos: () => Promise.resolve(extra.gitRepos ?? []),
      logos: () => Promise.resolve({}),
      branches: () => Promise.resolve({}),
      onBranchesChanged: () => () => {},
      pullRequests: () => Promise.resolve({}),
      onPullRequestsChanged: () => () => {},
      ciPolls: () => Promise.resolve({}),
      onCIPollsChanged: () => () => {},
      viewerLogins: () => Promise.resolve({}),
      onViewerLoginsChanged: () => () => {},
      recheckPullRequest: () => Promise.resolve(),
      activated: () => {},
      add: () => {},
      onAutoPullChanged: () => () => {},
      mutate: () => Promise.resolve({ outcome: 'refused' }),
      remove: () => Promise.resolve({ outcome: 'refused' } as const),
      onEvicted: () => () => {},
      onSelect: () => () => {},
      onChanged: () => () => {},
    },
    worktrees: {
      create: extra.create ?? (() => Promise.resolve(null)),
      quickCreate: () => Promise.resolve(null),
      rename: () => Promise.resolve(null),
      usedNames,
      existing: () => Promise.resolve({ type: 'unavailable', message: '' }),
      archive: () => Promise.resolve(null),
      commitArchive: () => Promise.resolve(null),
      delete: () => Promise.resolve(null),
      advanceDirtyArchive: () => {},
      dismissError: () => {},
      onStateChanged: extra.onStateChanged ?? (() => () => {}),
    },
    uiState: {
      collapsedGroups: () => Promise.resolve([]),
      setCollapsedGroups: () => Promise.resolve(),
      foldedWorktrees: () => Promise.resolve([]),
      setFoldedWorktrees: () => Promise.resolve(),
      splitRatio: () => Promise.resolve(0.5),
      sidebarWidth: () => Promise.resolve(260),
      setSidebarWidth: () => Promise.resolve(),
      markdownPreviewRatio: () => Promise.resolve(0.5),
      setMarkdownPreviewRatio: () => Promise.resolve(),
      setSplitRatio: () => Promise.resolve(),
      startCommands: () => Promise.resolve({ issue: '/implement', pullRequest: '/code-review', handover: '/handover-pickup' }),
      setStartCommands: () => Promise.resolve(),
      tasksFolder: () => Promise.resolve(''),
      setTasksFolder: () => Promise.resolve(null),
      defaultClaudeCommand: () => Promise.resolve('claude'),
      setDefaultClaudeCommand: () => Promise.resolve(),
      wordWrap: () => Promise.resolve(false),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(true),
      setFileTreeVisible: () => Promise.resolve(),
      sidebarVisible: () => Promise.resolve(true),
      setSidebarVisible: () => Promise.resolve(),
      columnRatios: () => Promise.resolve(null),
      setColumnRatios: () => {},
      openFiles: () => Promise.resolve(null),
      setOpenFiles: () => {},
    },
    menu: { on: () => () => {} },
    terminals: {
      domRenderer: false,
      open: () => Promise.resolve(),
      attach: () => Promise.resolve({ buffered: '', alive: false }),
      detach: () => {},
      write: () => {},
      writeBinary: () => {},
      typed: () => {},
      resize: () => {},
      restart: () => Promise.resolve(true),
      setForeground: () => {},
      stop: () => {},
      onData: () => () => {},
      onExit: () => () => {},
      state: () => Promise.resolve({ running: [], attention: [], working: [], done: [], messages: {} }),
      onState: () => () => {},
    },
    files: {
      list: () => Promise.resolve({ kind: 'ok', entries: [] }),
      enumerate: () => Promise.resolve([]),
      read: () => Promise.resolve({ kind: 'denied' }),
      pathKind: () => Promise.resolve('missing'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
      create: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      rename: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      move: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      trash: () => Promise.resolve('not implemented'),
      watch: () => {},
      unwatch: () => {},
      reveal: () => {},
      onChanged: () => () => {},
    },
    git: {
      status: () =>
        Promise.resolve({
          repositoryRoot: null,
          branch: { type: 'unknown' as const },
          aheadCount: 0,
          behindCount: 0,
          staged: [],
          unstaged: [],
          statusUnreadable: false,
        }),
      stage: () => Promise.resolve({ ok: true as const }),
      unstage: () => Promise.resolve({ ok: true as const }),
      discard: () => Promise.resolve({ ok: true as const }),
      diff: () => Promise.resolve({ kind: 'empty' as const }),
      log: () => Promise.resolve({ commits: [], hasMore: false, upstream: null, base: null }),
      commitFiles: () => Promise.resolve(null),
      commitDiff: () => Promise.resolve({ kind: 'empty' as const }),
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
    browser: { routePullRequestLinks: () => {} },
    external: { openInVSCode: () => {}, openInITerm: () => {}, openOnGitHub: () => {}, openPullRequest: () => {}, openURL: () => {}, openPreviewLink: () => {} },
    remoteLists: { issues: () => Promise.resolve({ status: 'ok' as const, items: [] }), issuesBrowseURL: () => Promise.resolve(null), pullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), pullRequestsBrowseURL: () => Promise.resolve(null), searchPullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), onRefresh: () => () => {}, ...extra.remoteLists },
    tasks: { list: () => Promise.resolve([]), add: () => Promise.resolve(null), update: () => Promise.resolve(null), delete: () => Promise.resolve(false) },
    linear: { keyStatus: () => Promise.resolve('notConfigured' as const), saveKey: () => Promise.resolve(false), lookUp: () => Promise.resolve(null), ...extra.linear },
    myPullRequests: { read: () => new Promise<never>(() => undefined), repoWorkspaces: () => Promise.resolve({}) },
    lifecycle: { onDirtyDocuments: () => () => {}, onSaveDocuments: () => () => {}, ready: () => {}, updateInstalled: () => Promise.resolve(false), onUpdateInstalled: () => () => {}, restart: () => {} },
    activity: { log: () => Promise.resolve(null), onRefresh: () => () => {} },
  }
}

const stores: GitRepoIDStore[] = []
let lastSidebar: SidebarView | null = null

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
  lastSidebar = sidebar
  await sidebar.ready
  await new Promise((resolve) => setTimeout(resolve, 0))
  sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(openSpy).toHaveBeenCalledTimes(1)
  return openSpy.mock.calls[0]![0] as NewWorktreeSheetOptions
}

describe('the New Worktree sheet’s loadUsedNames wiring', () => {
  it('resolves null when worktrees.usedNames resolves null — "could not tell" reaches the sheet unmodified', async () => {
    const options = await openSheetWith(() => Promise.resolve(null))
    await expect(options.loadUsedNames()).resolves.toBeNull()
  })

  it('resolves the real set when worktrees.usedNames resolves an array', async () => {
    const options = await openSheetWith(() => Promise.resolve(['main', 'dev']))
    await expect(options.loadUsedNames()).resolves.toEqual(new Set(['main', 'dev']))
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

  it("sends a Pull Request tab's Create to worktrees.create and shows the checkout failure the flows push back", async () => {
    let push: Parameters<StewardApi['worktrees']['onStateChanged']>[0] = () => {}
    const onStateChanged = (cb: typeof push) => {
      push = cb
      return () => {}
    }
    const create = vi.fn((_parentID: string, _source: unknown, _folder: string) => Promise.resolve<string | null>(null))
    const options = await openSheetWith(noNames, { gitRepos: ['a'], create, onStateChanged })
    options.onCreate({ kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(create).toHaveBeenCalledWith('a', { kind: 'pullRequest', pullRequest: { number: 76, worktreeName: 'pr-76' } }, '')
    // `openPullRequestInWorktree` reports a failed checkout through the flows' error queue, not the create's return.
    const refusal = 'Could not check out PR #76:\nno pull requests found for branch'
    push({ creatingParentIDs: [], renamingIDs: [], archivingIDs: [], removingIDs: [], errors: [refusal], confirmingDirtyArchive: null })
    expect(lastSidebar!.el.querySelector('.viewer-alert__message')?.textContent).toBe(refusal)
  })
})
