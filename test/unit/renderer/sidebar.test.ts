import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { isOverlayOpen } from '../../../src/renderer/overlay.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import type { MenuChannel } from '../../../src/shared/menu.ts'
import type { TerminalState } from '../../../src/shared/session.ts'
import type { AutoPullStatusMap } from '../../../src/shared/autoPull.ts'
import type { BranchMap } from '../../../src/shared/worktreeBranches.ts'
import { HOVER_SHEET_DELAY_MS, HOVER_SHEET_GRACE_MS } from '../../../src/renderer/worktreeHoverSheet.ts'
import { countChecks, loginHostKey, type CIPollMap, type ViewerLoginMap, type WorktreeCIPoll } from '../../../src/shared/worktreeCIStatus.ts'
import type { PullRequestMap, WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'
import type { ExistingWorktreesResult } from '../../../src/shared/gitWorktree.ts'
import type { NewWorktreeSource, WorktreeFlowsState } from '../../../src/shared/worktreeFlows.ts'
import { until } from '../helpers/wait.ts'
import { NAMES } from '../../../src/shared/worktreeName.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { ROW_STATES, type RowState } from '../../../src/shared/sidebarItems.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { Mutation, MutateOutcome } from '../../../src/shared/workspaceMutate.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const menuHandlers = new Map<MenuChannel, Set<(checked: boolean) => void>>()
const stateHandlers = new Set<(state: TerminalState) => void>()
const worktreeStateHandlers = new Set<(state: WorktreeFlowsState) => void>()
const autoPullHandlers = new Set<(statuses: AutoPullStatusMap) => void>()
/** Every id the sidebar reported as activated, in order — auto-pull's selection trigger. */
const activatedIDs: string[] = []
/** Every store `newSidebar` builds, disposed in `afterEach` regardless of whether the test disposed its sidebar. */
const gitRepoStores: GitRepoIDStore[] = []

function emptyWorktreeFlowsState(): WorktreeFlowsState {
  return {
    creatingParentIDs: [],
    renamingIDs: [],
    archivingIDs: [],
    removingIDs: [],
    errors: [],
    confirmingDirtyArchive: null,
  }
}

const pullRequestHandlers = new Set<(map: PullRequestMap) => void>()
const ciPollHandlers = new Set<(map: CIPollMap) => void>()
const viewerLoginHandlers = new Set<(map: ViewerLoginMap) => void>()

function subscribe<T>(handlers: Set<(map: T) => void>, cb: (map: T) => void): () => void {
  handlers.add(cb)
  return () => handlers.delete(cb)
}

function push<T>(handlers: Set<(map: T) => void>, map: T): void {
  for (const handler of [...handlers]) handler(map)
}

/** Pushes an `autoPull:state` payload to every `SidebarView` currently subscribed. */
function pushAutoPullState(statuses: AutoPullStatusMap): void {
  for (const handler of [...autoPullHandlers]) handler(statuses)
}

/** Pushes a `worktrees:state` payload to every `SidebarView` currently subscribed. */
function pushWorktreeState(state: Partial<WorktreeFlowsState>): void {
  const full = { ...emptyWorktreeFlowsState(), ...state }
  for (const handler of [...worktreeStateHandlers]) handler(full)
}

/** `steward` must already be stubbed (`vi.stubGlobal`) before this runs — the store reads it at construction. */
function newSidebar(onSelect: (workspace: Workspace | null) => void = () => {}): SidebarView {
  const store = new GitRepoIDStore()
  gitRepoStores.push(store)
  return new SidebarView(onSelect, store)
}

function fireMenu(channel: MenuChannel): void {
  for (const handler of [...(menuHandlers.get(channel) ?? [])]) handler(false)
}

function pushState(state: TerminalState): void {
  for (const handler of [...stateHandlers]) handler(state)
}

/** Row identity and order, as the reconcile leaves it. */
function rowLabels(sidebar: SidebarView): string[] {
  return [...sidebar.el.querySelectorAll('.sidebar-row')].map(
    (row) => row.querySelector('.sidebar-name, .sidebar-row__label')?.textContent ?? '',
  )
}

function nameClass(sidebar: SidebarView, index: number): string {
  return [...sidebar.el.querySelectorAll('.sidebar-name')][index]!.className
}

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

function stubApi(overrides: {
  read?: () => Promise<Awaited<ReturnType<StewardApi['workspaces']['read']>>>
  gitRepos?: () => Promise<string[]>
  logos?: () => Promise<Record<string, string>>
  branches?: () => Promise<BranchMap>
  collapsedGroups?: () => Promise<string[]>
  foldedWorktrees?: () => Promise<string[]>
  setFoldedWorktrees?: (ids: string[]) => Promise<void>
  onChanged?: (cb: () => void) => () => void
  onSelect?: (cb: (id: string, opensPullRequest: boolean) => void) => () => void
  mutate?: (mutation: Mutation) => Promise<MutateOutcome>
  recheckPullRequest?: (id: string) => Promise<void>
  terminalState?: () => Promise<TerminalState>
  worktrees?: {
    create?: (parentID: string, source: NewWorktreeSource, folder: string) => Promise<string | null>
    quickCreate?: (parentID: string) => Promise<string | null>
    rename?: (id: string, newName: string) => Promise<string | null>
    usedNames?: (parentID: string) => Promise<string[] | null>
    existing?: (parentID: string) => Promise<ExistingWorktreesResult>
    archive?: (id: string) => Promise<string | null>
    commitArchive?: (id: string) => Promise<string | null>
    delete?: (id: string) => Promise<string | null>
    advanceDirtyArchive?: () => void
    dismissError?: () => void
  }
}): StewardApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: overrides.read ?? (() => Promise.resolve({ ok: true, workspaces: [] })),
      gitRepos: overrides.gitRepos ?? (() => Promise.resolve([])),
      logos: overrides.logos ?? (() => Promise.resolve({})),
      branches: overrides.branches ?? (() => Promise.resolve({})),
      onBranchesChanged: () => () => {},
      pullRequests: () => Promise.resolve({}),
      onPullRequestsChanged: (cb: (map: PullRequestMap) => void) => subscribe(pullRequestHandlers, cb),
      ciPolls: () => Promise.resolve({}),
      onCIPollsChanged: (cb: (map: CIPollMap) => void) => subscribe(ciPollHandlers, cb),
      viewerLogins: () => Promise.resolve({}),
      onViewerLoginsChanged: (cb: (map: ViewerLoginMap) => void) => subscribe(viewerLoginHandlers, cb),
      recheckPullRequest: overrides.recheckPullRequest ?? (() => Promise.resolve()),
      activated: (id: string) => activatedIDs.push(id),
      add: () => {},
      onAutoPullChanged: (cb: (statuses: AutoPullStatusMap) => void) => {
        autoPullHandlers.add(cb)
        return () => autoPullHandlers.delete(cb)
      },
      mutate: overrides.mutate ?? (() => Promise.resolve({ outcome: 'refused' })),
      remove: () => Promise.resolve({ outcome: 'refused' } as const),
      onEvicted: () => () => {},
      onChanged: overrides.onChanged ?? (() => () => {}),
      onSelect: overrides.onSelect ?? (() => () => {}),
    },
    worktrees: {
      create: overrides.worktrees?.create ?? (() => Promise.resolve(null)),
      quickCreate: overrides.worktrees?.quickCreate ?? (() => Promise.resolve(null)),
      rename: overrides.worktrees?.rename ?? (() => Promise.resolve(null)),
      usedNames: overrides.worktrees?.usedNames ?? (() => Promise.resolve([])),
      existing: overrides.worktrees?.existing ?? (() => Promise.resolve({ type: 'unavailable', message: '' })),
      archive: overrides.worktrees?.archive ?? (() => Promise.resolve(null)),
      commitArchive: overrides.worktrees?.commitArchive ?? (() => Promise.resolve(null)),
      delete: overrides.worktrees?.delete ?? (() => Promise.resolve(null)),
      advanceDirtyArchive: overrides.worktrees?.advanceDirtyArchive ?? (() => {}),
      dismissError: overrides.worktrees?.dismissError ?? (() => {}),
      onStateChanged: (cb: (state: WorktreeFlowsState) => void) => {
        worktreeStateHandlers.add(cb)
        return () => worktreeStateHandlers.delete(cb)
      },
    },
    uiState: {
      collapsedGroups: overrides.collapsedGroups ?? (() => Promise.resolve([])),
      setCollapsedGroups: vi.fn(() => Promise.resolve()),
      foldedWorktrees: overrides.foldedWorktrees ?? (() => Promise.resolve([])),
      setFoldedWorktrees: overrides.setFoldedWorktrees ?? (() => Promise.resolve()),
      splitRatio: () => Promise.resolve(0.5),
      sidebarWidth: () => Promise.resolve(260),
      setSidebarWidth: () => Promise.resolve(),
      markdownPreviewRatio: () => Promise.resolve(0.5),
      setMarkdownPreviewRatio: () => Promise.resolve(),
      setSplitRatio: vi.fn(() => Promise.resolve()),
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
    menu: {
      on: (channel, cb) => {
        const handlers = menuHandlers.get(channel) ?? new Set()
        menuHandlers.set(channel, handlers)
        handlers.add(cb)
        return () => handlers.delete(cb)
      },
    },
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
      state: overrides.terminalState ?? (() => Promise.resolve({ running: [], attention: [], working: [], done: [], messages: {} })),
      onData: () => () => {},
      onExit: () => () => {},
      onState: (cb) => {
        stateHandlers.add(cb)
        return () => stateHandlers.delete(cb)
      },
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
          branch: { type: 'unknown' },
          aheadCount: 0,
          behindCount: 0,
          staged: [],
          unstaged: [],
          statusUnreadable: false,
        }),
      stage: () => Promise.resolve({ ok: true }),
      unstage: () => Promise.resolve({ ok: true }),
      discard: () => Promise.resolve({ ok: true }),
      diff: () => Promise.resolve({ kind: 'empty' as const }),
      log: () => Promise.resolve({ commits: [], hasMore: false, upstream: null, base: null }),
      commitFiles: () => Promise.resolve(null),
      commitDiff: () => Promise.resolve({ kind: 'empty' as const }),
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
    browser: { routePullRequestLinks: () => {} },
    external: {
      openInVSCode: () => {},
      openInITerm: () => {},
      openOnGitHub: () => {}, openPullRequest: () => {}, openURL: () => {}, openPreviewLink: () => {},
    },
    remoteLists: { issues: () => Promise.resolve({ status: 'ok' as const, items: [] }), issuesBrowseURL: () => Promise.resolve(null), pullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), pullRequestsBrowseURL: () => Promise.resolve(null), searchPullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), onRefresh: () => () => {} },
    tasks: { list: () => Promise.resolve([]), add: () => Promise.resolve(null), update: () => Promise.resolve(null), delete: () => Promise.resolve(false) },
    linear: { keyStatus: () => Promise.resolve('notConfigured' as const), saveKey: () => Promise.resolve(false), lookUp: () => Promise.resolve(null) },
    myPullRequests: { read: () => new Promise<never>(() => undefined), repoWorkspaces: () => Promise.resolve({}) },
    lifecycle: { onDirtyDocuments: () => () => {}, onSaveDocuments: () => () => {}, ready: () => {}, updateInstalled: () => Promise.resolve(false), onUpdateInstalled: () => () => {}, restart: () => {} },
    activity: {
      log: () => Promise.resolve(null),
      onRefresh: () => () => {},
    },
  }
}

beforeEach(() => {
  menuHandlers.clear()
  stateHandlers.clear()
  worktreeStateHandlers.clear()
  autoPullHandlers.clear()
  activatedIDs.length = 0
})

afterEach(() => {
  for (const store of gitRepoStores) store.dispose()
  gitRepoStores.length = 0
  vi.unstubAllGlobals()
})

describe('SidebarView', () => {
  it('renders the rows for a loaded fixture list, in order', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward', group: 'Work' }),
      workspace({ id: 'a1', name: 'fix-thing', path: '~/code/steward/fix-thing', parentID: 'a' }),
      workspace({ id: 'b', name: 'other', path: '~/code/other' }),
    ]
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), gitRepos: () => Promise.resolve(['a']) }),
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready
    await sidebar.gitRepoIDsReady

    const rows = [...sidebar.el.querySelectorAll('.sidebar-row')]
    expect(rows.map((row) => row.className)).toEqual([
      'sidebar-row sidebar-row--group',
      'sidebar-row sidebar-row--workspace',
      'sidebar-row sidebar-row--worktree',
      'sidebar-row sidebar-row--workspace',
    ])
    expect(sidebar.el.textContent).toContain('Work (1)')
    expect(sidebar.el.textContent).toContain('steward')
    expect(sidebar.el.textContent).toContain('~/code/steward')
    expect(sidebar.el.textContent).toContain('fix-thing')
    expect(sidebar.el.textContent).toContain('other')
    expect(sidebar.el.querySelector('.sidebar-git-badge')).not.toBeNull()
  })

  // Review Important 2: readWorkspaces' git-badge stat is untimed and can hang forever on a
  // dead mount or a VM that isn't up. The badge fetch must be a second, independent call the
  // sidebar renders without — rows appear even if it never resolves.
  it('renders rows without waiting on the git-repo badge fetch, which can hang', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), gitRepos: () => new Promise(() => {}) }),
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready

    expect(sidebar.el.querySelectorAll('.sidebar-row--workspace')).toHaveLength(1)
    expect(sidebar.el.querySelector('.sidebar-git-badge')).toBeNull()
    sidebar.dispose()
  })

  it('selects a workspace on click and reports it', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))

    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
    expect(sidebar.el.querySelector('.sidebar-row--workspace')!.classList.contains('sidebar-row--selected')).toBe(true)
  })

  it('showHome clears the selection and reports null once, and does nothing with nothing selected', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))

    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready
    sidebar.showHome()
    expect(onSelect).not.toHaveBeenCalled()

    sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
    onSelect.mockClear()
    sidebar.showHome()

    expect(onSelect.mock.calls).toEqual([[null]])
    expect(sidebar.el.querySelector('.sidebar-row--selected')).toBeNull()
    sidebar.dispose()
  })

  it('folds a workspace\'s worktrees on chevron click and saves the folded set', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', parentID: 'a' }),
      workspace({ id: 'a2', name: 'feat', parentID: 'a' }),
    ]
    const setFoldedWorktrees = vi.fn(() => Promise.resolve())
    vi.stubGlobal('steward', stubApi({
      read: () => Promise.resolve({ ok: true, workspaces: fixture }),
      setFoldedWorktrees,
    }))

    const sidebar = newSidebar(() => {})
    await sidebar.ready
    expect(sidebar.el.querySelectorAll('.sidebar-row--worktree')).toHaveLength(2)

    sidebar.el.querySelector('.sidebar-fold')!.dispatchEvent(new Event('click', { bubbles: true }))

    expect(setFoldedWorktrees).toHaveBeenCalledWith(['a'])
    expect(sidebar.el.querySelectorAll('.sidebar-row--worktree')).toHaveLength(0)
    expect(sidebar.el.querySelector('.sidebar-fold .codicon-chevron-right')).not.toBeNull()
    sidebar.dispose()
  })

  // Removing the last worktree moves nothing else in the parent's row key — the archive and delete
  // flags are keyed by the worktree's own id — so a key that misses `worktreeCount` reuses the row
  // and leaves a chevron on a workspace that has nothing left to fold.
  it('drops the chevron when the last worktree goes, and brings it back with the next one', async () => {
    let changedListener: (() => void) | undefined
    const parent = workspace({ id: 'a', name: 'steward' })
    const state = { workspaces: [parent, workspace({ id: 'a1', name: 'fix', parentID: 'a' })] }
    vi.stubGlobal('steward', stubApi({
      read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }),
      onChanged: (cb) => {
        changedListener = cb
        return () => {
          changedListener = undefined
        }
      },
    }))

    const sidebar = newSidebar(() => {})
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-fold')).not.toBeNull()

    state.workspaces = [parent]
    changedListener?.()
    await tick()

    expect(sidebar.el.querySelector('.sidebar-fold')).toBeNull()

    // The control: a worktree back means a chevron back, so the assertion above is not just
    // reading a sidebar that lost the ability to render one.
    state.workspaces = [parent, workspace({ id: 'a2', name: 'feat', parentID: 'a' })]
    changedListener?.()
    await tick()

    expect(sidebar.el.querySelector('.sidebar-fold')).not.toBeNull()
    sidebar.dispose()
  })

  // The fold's own row key, not the worktree's: a bell on a folded-away worktree changes nothing
  // else in the parent row — `nameStyle` reads only that row's own id — so a key that misses
  // `hiddenAttention` reuses the row and the mark never lands.
  it('marks a folded workspace when a hidden worktree rings the bell, and clears it again', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', parentID: 'a' }),
    ]
    vi.stubGlobal('steward', stubApi({
      read: () => Promise.resolve({ ok: true, workspaces: fixture }),
      foldedWorktrees: () => Promise.resolve(['a']),
    }))

    const sidebar = newSidebar(() => {})
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-fold--attention')).toBeNull()

    pushState({ running: [], attention: ['a1'], working: [], done: [], messages: {} })
    expect(sidebar.el.querySelector('.sidebar-fold--attention')).not.toBeNull()

    // The control: the mark goes when the bell does, rather than sticking on the reused row.
    pushState({ running: [], attention: [], working: [], done: [], messages: {} })
    expect(sidebar.el.querySelector('.sidebar-fold--attention')).toBeNull()
    sidebar.dispose()
  })

  it('marks a working row on its existing element, and through a rebuild for another reason', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', parentID: 'a' }),
    ]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const sidebar = newSidebar(() => {})
    await sidebar.ready
    pushState({ running: ['a', 'a1'], attention: [], working: [], done: [], messages: {} })
    const top = sidebar.el.querySelector('.sidebar-row--workspace')!
    const worktree = sidebar.el.querySelector('.sidebar-row--worktree')!
    expect(top.classList.contains('sidebar-row--working')).toBe(false)

    pushState({ running: ['a', 'a1'], attention: [], working: ['a', 'a1'], done: [], messages: {} })
    expect(sidebar.el.querySelector('.sidebar-row--workspace')).toBe(top)
    expect(sidebar.el.querySelector('.sidebar-row--worktree')).toBe(worktree)
    expect(top.classList.contains('sidebar-row--working')).toBe(true)
    expect(worktree.classList.contains('sidebar-row--working')).toBe(true)
    expect(worktree.querySelector('.sidebar-row-spinner')).toBeNull()

    pushState({ running: ['a', 'a1'], attention: ['a'], working: ['a1'], done: [], messages: {} })
    const rebuilt = sidebar.el.querySelector('.sidebar-row--workspace')!
    expect(rebuilt).not.toBe(top)
    expect(rebuilt.classList.contains('sidebar-row--working')).toBe(false)

    pushState({ running: ['a', 'a1'], attention: [], working: ['a'], done: [], messages: {} })
    expect(sidebar.el.querySelector('.sidebar-row--workspace')!.classList.contains('sidebar-row--working')).toBe(true)
    sidebar.dispose()
  })

  it('starts folded when the stored set names the workspace', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', parentID: 'a' }),
    ]
    vi.stubGlobal('steward', stubApi({
      read: () => Promise.resolve({ ok: true, workspaces: fixture }),
      foldedWorktrees: () => Promise.resolve(['a']),
    }))

    const sidebar = newSidebar(() => {})
    await sidebar.ready

    expect(sidebar.el.querySelectorAll('.sidebar-row--worktree')).toHaveLength(0)
    sidebar.dispose()
  })

  it('folds a group on header click and saves the collapsed set', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward', group: 'Work' }),
      workspace({ id: 'b', name: 'other', group: 'Work' }),
    ]
    const setCollapsedGroups = vi.fn(() => Promise.resolve())
    vi.stubGlobal(
      'steward',
      {
        ...stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }),
        uiState: {
          collapsedGroups: () => Promise.resolve([]),
          setCollapsedGroups,
          foldedWorktrees: () => Promise.resolve([]),
          setFoldedWorktrees: () => Promise.resolve(),
          splitRatio: () => Promise.resolve(0.5),
          sidebarWidth: () => Promise.resolve(260),
          setSidebarWidth: () => Promise.resolve(),
          markdownPreviewRatio: () => Promise.resolve(0.5),
          setMarkdownPreviewRatio: () => Promise.resolve(),
          setSplitRatio: vi.fn(() => Promise.resolve()),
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
      } satisfies StewardApi,
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready

    const header = sidebar.el.querySelector('.sidebar-row--group')!
    expect(header.querySelector('.codicon-chevron-down')).not.toBeNull()

    header.dispatchEvent(new Event('click', { bubbles: true }))

    expect(setCollapsedGroups).toHaveBeenCalledWith(['Work'])
    expect(sidebar.el.querySelector('.sidebar-row--group')!.querySelector('.codicon-chevron-right')).not.toBeNull()
    expect(sidebar.el.querySelectorAll('.sidebar-row--workspace')).toHaveLength(0)
  })

  it('renders an error banner on a failed load, keeping previous rows underneath', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    let call = 0
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => {
          call += 1
          return call === 1
            ? Promise.resolve({ ok: true, workspaces: fixture })
            : Promise.resolve({ ok: false, error: 'Could not read workspaces.json: boom' })
        },
      }),
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-banner')).toBeNull()

    await sidebar.load()

    expect(sidebar.el.querySelector('.sidebar-banner')?.textContent).toContain('boom')
    expect(sidebar.el.querySelector('.sidebar-banner__hint')?.textContent).toContain(
      '~/.config/steward/workspaces.json',
    )
    // The collapsed rail hides both text spans, so the title is the only way the message survives
    // there — and the rail is a setting that persists across launches.
    const title = sidebar.el.querySelector('.sidebar-banner')?.getAttribute('title')
    expect(title).toContain('boom')
    expect(title).toContain('~/.config/steward/workspaces.json')
    expect(sidebar.el.textContent).toContain('steward')
  })

  // Review Important 1: a rejected IPC call (a thrown main-process handler, a missing
  // registerHandlers() registration) must render the banner too, not just a decoded `{ ok: false }`.
  it('renders the banner when the IPC call itself rejects', async () => {
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.reject(new Error('workspaces:read is not registered')) }),
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready

    expect(sidebar.el.querySelector('.sidebar-banner')?.textContent).toContain('workspaces:read is not registered')
    expect(sidebar.el.querySelector('.codicon-warning')).not.toBeNull()
    expect(sidebar.el.querySelector('.sidebar-banner__hint')).toBeNull()
  })

  it('reloads and re-renders when the bridge sends config:changed, keeping unaffected rows', async () => {
    let changedListener: (() => void) | undefined
    const state = { workspaces: [workspace({ id: 'a', name: 'steward' })] }
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }),
        onChanged: (cb) => {
          changedListener = cb
          return () => {
            changedListener = undefined
          }
        },
      }),
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready
    const rowBefore = sidebar.el.querySelector('.sidebar-row--workspace')
    expect(sidebar.el.textContent).not.toContain('other')

    state.workspaces = [...state.workspaces, workspace({ id: 'b', name: 'other' })]
    changedListener?.()
    await tick()

    expect(sidebar.el.textContent).toContain('other')
    expect(sidebar.el.querySelectorAll('.sidebar-row--workspace')).toHaveLength(2)
    expect(sidebar.el.querySelector('.sidebar-row--workspace')).toBe(rowBefore)
    sidebar.dispose()
  })

  // The reconcile keys a group header on its name, which a joining member does not change — so
  // the count is only repainted because the row key reads it.
  it('repaints a group header’s count when a workspace joins the group', async () => {
    let changedListener: (() => void) | undefined
    const state = {
      workspaces: [workspace({ id: 'a', name: 'a', group: 'Work' }), workspace({ id: 'b', name: 'b', path: '~/b' })],
    }
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }),
        onChanged: (cb) => {
          changedListener = cb
          return () => {
            changedListener = undefined
          }
        },
      }),
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-row--group')?.textContent).toContain('Work (1)')

    state.workspaces = [state.workspaces[0]!, workspace({ id: 'b', name: 'b', path: '~/b', group: 'Work' })]
    changedListener?.()
    await tick()

    expect(sidebar.el.querySelector('.sidebar-row--group')?.textContent).toContain('Work (2)')
    sidebar.dispose()
  })

  // Review Minor 3: dispose() while the constructor's own load() is still in flight must stop
  // that load from rebuilding rows into the now-detached element.
  it('does not rebuild into a detached element when disposed before the initial load settles', async () => {
    let resolveRead: (value: Awaited<ReturnType<StewardApi['workspaces']['read']>>) => void
    const pending = new Promise<Awaited<ReturnType<StewardApi['workspaces']['read']>>>((resolve) => {
      resolveRead = resolve
    })
    vi.stubGlobal('steward', stubApi({ read: () => pending }))

    const sidebar = newSidebar(() => {})
    sidebar.dispose()
    resolveRead!({ ok: true, workspaces: [workspace({ id: 'a' })] })
    await sidebar.ready

    expect(sidebar.el.querySelectorAll('.sidebar-row')).toHaveLength(0)
  })

  // Final review Minor: setBanner() lacked the disposed guard that rebuild() has, so a load()
  // that rejects after dispose() inserted a banner into the already-detached element.
  it('does not insert a banner into a detached element when disposed before a rejected load settles', async () => {
    let rejectRead: (error: Error) => void
    const pending = new Promise<Awaited<ReturnType<StewardApi['workspaces']['read']>>>((_resolve, reject) => {
      rejectRead = reject
    })
    vi.stubGlobal('steward', stubApi({ read: () => pending }))

    const sidebar = newSidebar(() => {})
    sidebar.dispose()
    rejectRead!(new Error('boom'))
    await sidebar.ready

    expect(sidebar.el.querySelector('.sidebar-banner')).toBeNull()
  })

  describe('workspace navigation (menu:selectPrevious / menu:selectNext)', () => {
    function fixtureWithGroup(): Workspace[] {
      return [
        workspace({ id: 'a', name: 'alpha', group: 'Work' }),
        workspace({ id: 'b', name: 'beta', group: 'Work' }),
        workspace({ id: 'c', name: 'gamma' }),
      ]
    }

    async function sidebarWithGroup(onSelect: (workspace: Workspace | null) => void): Promise<SidebarView> {
      vi.stubGlobal(
        'steward',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixtureWithGroup() }) }),
      )
      const sidebar = newSidebar(onSelect)
      await sidebar.ready
      return sidebar
    }

    it('menu:selectNext enters the list at the first selectable row when nothing is selected', async () => {
      const onSelect = vi.fn()
      const sidebar = await sidebarWithGroup(onSelect)

      fireMenu('menu:selectNext')

      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
      sidebar.dispose()
    })

    it('menu:selectNext steps to the next selectable row, skipping the group header', async () => {
      const onSelect = vi.fn()
      const sidebar = await sidebarWithGroup(onSelect)

      sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }))

      fireMenu('menu:selectNext')

      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'b' }))
      sidebar.dispose()
    })

    it('menu:selectPrevious steps to the previous row and wraps at the start', async () => {
      const onSelect = vi.fn()
      const sidebar = await sidebarWithGroup(onSelect)

      sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }))

      fireMenu('menu:selectPrevious')

      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c' }))
      sidebar.dispose()
    })

    it('a null neighbor() result (single row, already selected) changes nothing', async () => {
      vi.stubGlobal(
        'steward',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a' })] }) }),
      )
      const onSelect = vi.fn()
      const sidebar = newSidebar(onSelect)
      await sidebar.ready

      sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
      onSelect.mockClear()

      fireMenu('menu:selectNext')

      expect(onSelect).not.toHaveBeenCalled()
      sidebar.dispose()
    })

    it('scrolls the newly selected row into view', async () => {
      const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
      const sidebar = await sidebarWithGroup(() => {})

      fireMenu('menu:selectNext')

      expect(scrollSpy).toHaveBeenCalled()
      sidebar.dispose()
      scrollSpy.mockRestore()
    })

    it('dispose() unsubscribes from the menu channels', async () => {
      const onSelect = vi.fn()
      const sidebar = await sidebarWithGroup(onSelect)
      sidebar.dispose()

      fireMenu('menu:selectNext')

      expect(onSelect).not.toHaveBeenCalled()
    })
  })

  describe('live terminal state', () => {
    function fixture(): Workspace[] {
      return [
        workspace({ id: 'a', name: 'alpha', group: 'Work' }),
        workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
        workspace({ id: 'b', name: 'beta' }),
      ]
    }

    async function loaded(): Promise<SidebarView> {
      vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture() }) }))
      const sidebar = newSidebar(() => {})
      await sidebar.ready
      return sidebar
    }

    it('reads the running state it missed before subscribing', async () => {
      vi.stubGlobal(
        'steward',
        stubApi({
          read: () => Promise.resolve({ ok: true, workspaces: fixture() }),
          terminalState: () => Promise.resolve({ running: ['a'], attention: [], working: [], done: [], messages: {} }),
        }),
      )
      const sidebar = newSidebar(() => {})
      await sidebar.ready
      await Promise.resolve()

      expect(nameClass(sidebar, 0)).toContain('name-running')
      sidebar.dispose()
    })

    // The read leaves main with the set as it is then. A restore spawn publishing in the
    // same turn makes that answer older than the push it lands behind.
    it('drops the catch-up read once a push has arrived, so an older snapshot cannot take a row back', async () => {
      let answer: (state: TerminalState) => void = () => {}
      vi.stubGlobal(
        'steward',
        stubApi({
          read: () => Promise.resolve({ ok: true, workspaces: fixture() }),
          terminalState: () => new Promise<TerminalState>((resolve) => (answer = resolve)),
        }),
      )
      const sidebar = newSidebar(() => {})
      await sidebar.ready

      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
      expect(nameClass(sidebar, 0)).toContain('name-running')

      answer({ running: [], attention: [], working: [], done: [], messages: {} })
      await Promise.resolve()
      await Promise.resolve()

      expect(nameClass(sidebar, 0)).toContain('name-running')
      sidebar.dispose()
    })

    it('moves a row from idle to running to attention', async () => {
      const sidebar = await loaded()
      expect(nameClass(sidebar, 0)).toContain('name-idle')

      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
      expect(nameClass(sidebar, 0)).toContain('name-running')

      // Attention wins over running, and the workspace is both at the end of a turn.
      pushState({ running: ['a'], attention: ['a'], working: [], done: [], messages: {} })
      expect(nameClass(sidebar, 0)).toContain('name-attention')

      pushState({ running: [], attention: [], working: [], done: [], messages: {} })
      expect(nameClass(sidebar, 0)).toContain('name-idle')
      sidebar.dispose()
    })

    it('lights the group header when a member needs attention', async () => {
      const sidebar = await loaded()
      expect(sidebar.el.querySelector('.sidebar-row--group .sidebar-row__label')!.className).toContain('name-idle')

      pushState({ running: [], attention: ['a'], working: [], done: [], messages: {} })

      expect(sidebar.el.querySelector('.sidebar-row--group .sidebar-row__label')!.className).toContain(
        'name-attention',
      )
      sidebar.dispose()
    })

    it('reuses the row elements when a state push changes nothing', async () => {
      const sidebar = await loaded()
      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
      const before = [...sidebar.el.querySelectorAll('.sidebar-row')]

      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })

      const after = [...sidebar.el.querySelectorAll('.sidebar-row')]
      expect(after).toHaveLength(before.length)
      for (const [index, row] of after.entries()) expect(row).toBe(before[index])
      sidebar.dispose()
    })

    it('recreates only the rows whose state changed', async () => {
      const sidebar = await loaded()
      const before = [...sidebar.el.querySelectorAll('.sidebar-row')]

      pushState({ running: ['a1'], attention: [], working: [], done: [], messages: {} })

      const after = [...sidebar.el.querySelectorAll('.sidebar-row')]
      expect(after[0]).toBe(before[0])
      expect(after[1]).toBe(before[1])
      expect(after[2]).not.toBe(before[2])
      expect(after[3]).toBe(before[3])
      sidebar.dispose()
    })

    it('keeps the rows in the exact expected order after a reconcile', async () => {
      const sidebar = await loaded()

      pushState({ running: ['b'], attention: ['a1'], working: [], done: [], messages: {} })

      expect(rowLabels(sidebar)).toEqual(['Work (1)', 'alpha', 'fix', 'beta'])
      expect([...sidebar.el.querySelectorAll('.sidebar-row')].map((row) => row.className)).toEqual([
        'sidebar-row sidebar-row--group',
        'sidebar-row sidebar-row--workspace',
        'sidebar-row sidebar-row--worktree',
        'sidebar-row sidebar-row--workspace',
      ])
      sidebar.dispose()
    })

    it('dispose() unsubscribes from the state feed', async () => {
      const sidebar = await loaded()
      sidebar.dispose()

      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })

      expect(sidebar.el.querySelectorAll('.sidebar-row')).toHaveLength(0)
    })
  })
})

// Removing or archiving the selected
// workspace left the workspace column rendering a row that is no longer in the sidebar.
describe('selection reconcile after a reload', () => {
  it('clears the selection, and says so, when the selected workspace leaves the list', async () => {
    const state = { workspaces: [workspace({ id: 'a', name: 'steward' }), workspace({ id: 'b', name: 'other' })] }
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }) }))
    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }))

    state.workspaces = [workspace({ id: 'b', name: 'other' })]
    await sidebar.load()

    expect(onSelect).toHaveBeenLastCalledWith(null)
    expect(sidebar.el.querySelector('.sidebar-row--selected')).toBeNull()
    sidebar.dispose()
  })

  // An archived worktree is still in the list — it just has no row — so membership alone is not
  // the test.
  it('clears the selection when the selected worktree is archived', async () => {
    const state = {
      workspaces: [
        workspace({ id: 'a', name: 'steward' }),
        workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
      ],
    }
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }) }))
    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-row--worktree')!.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a1' }))

    state.workspaces = state.workspaces.map((entry) => (entry.id === 'a1' ? { ...entry, archivedAt: 1 } : entry))
    await sidebar.load()

    expect(onSelect).toHaveBeenLastCalledWith(null)
    sidebar.dispose()
  })

  // `load()` used to leave a surviving selection's stale object
  // in place, which is exactly what left `main.ts`'s `selectedWorkspace` (and so the command bar,
  // the ⌘K palette, and the shortcut dispatcher) reading pre-edit data — an edited command's *old*
  // text would run. Re-notifying with the fresh object is the fix.
  it('re-notifies with the fresh workspace when the selection survives the reload', async () => {
    const state = { workspaces: [workspace({ id: 'a', name: 'steward' }), workspace({ id: 'b', name: 'other' })] }
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }) }))
    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
    onSelect.mockClear()

    state.workspaces = [workspace({ id: 'a', name: 'renamed' }), workspace({ id: 'b', name: 'other' })]
    await sidebar.load()

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a', name: 'renamed' }))
    expect(sidebar.el.querySelector('.sidebar-row--selected')).not.toBeNull()
    sidebar.dispose()
  })

  it('does not re-notify when nothing is selected', async () => {
    const state = { workspaces: [workspace({ id: 'a', name: 'steward' })] }
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }) }))
    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready

    await sidebar.load()

    expect(onSelect).not.toHaveBeenCalled()
    sidebar.dispose()
  })
})

// Two `config:changed` events in quick succession start two loads, and the first
// can resolve last — which used to leave the older snapshot on screen for good.
describe('overlapping loads', () => {
  type Read = Awaited<ReturnType<StewardApi['workspaces']['read']>>

  function pendingReads(): { resolvers: Array<(value: Read) => void>; api: StewardApi } {
    const resolvers: Array<(value: Read) => void> = []
    return {
      resolvers,
      api: stubApi({ read: () => new Promise<Read>((resolve) => resolvers.push(resolve)) }),
    }
  }

  it('renders the newer snapshot when the older load resolves last', async () => {
    const { resolvers, api } = pendingReads()
    vi.stubGlobal('steward', api)
    const sidebar = newSidebar()
    const second = sidebar.load()

    resolvers[1]!({ ok: true, workspaces: [workspace({ id: 'b', name: 'newer' })] })
    await second
    resolvers[0]!({ ok: true, workspaces: [workspace({ id: 'a', name: 'older' })] })
    await sidebar.ready

    expect(rowLabels(sidebar)).toEqual(['newer'])
    sidebar.dispose()
  })

  it('renders the newer snapshot when the older load resolves first', async () => {
    const { resolvers, api } = pendingReads()
    vi.stubGlobal('steward', api)
    const sidebar = newSidebar()
    const second = sidebar.load()

    resolvers[0]!({ ok: true, workspaces: [workspace({ id: 'a', name: 'older' })] })
    await sidebar.ready
    resolvers[1]!({ ok: true, workspaces: [workspace({ id: 'b', name: 'newer' })] })
    await second

    expect(rowLabels(sidebar)).toEqual(['newer'])
    sidebar.dispose()
  })
})

const ROW_HEIGHT = 20

function rowElements(sidebar: SidebarView): HTMLElement[] {
  return [...sidebar.el.querySelectorAll('.sidebar-row')] as HTMLElement[]
}

/** happy-dom lays nothing out, so every row is 0×0 — the drag reads `getBoundingClientRect`. */
function stubRects(sidebar: SidebarView): void {
  rowElements(sidebar).forEach((row, index) => {
    const top = index * ROW_HEIGHT
    row.getBoundingClientRect = () =>
      ({ top, height: ROW_HEIGHT, bottom: top + ROW_HEIGHT, left: 0, right: 0, width: 200, x: 0, y: top }) as DOMRect
  })
}

/** A `dragover` carrying a `dataTransfer`, which a bare `MouseEvent` has none of — the handler
 *  writes the cursor's own answer onto it, and the stub is the only way to read that back. */
function dragOverWithTransfer(row: HTMLElement, clientY: number): { dropEffect: string } {
  const transfer = { dropEffect: 'uninitialized' }
  const event = new MouseEvent('dragover', { bubbles: true, clientY })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  row.dispatchEvent(event)
  return transfer
}

/** A whole gesture: press on row `from`, hover the named half of row `over`, release there. */
function dragRow(sidebar: SidebarView, from: number, over: number, half: 'top' | 'bottom'): void {
  const rows = rowElements(sidebar)
  const clientY = over * ROW_HEIGHT + (half === 'top' ? 4 : ROW_HEIGHT - 4)
  rows[from]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
  rows[over]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY }))
  rows[over]!.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientY }))
}

async function sidebarWith(
  workspaces: Workspace[],
  mutations: Mutation[],
  onSelect: (workspace: Workspace | null) => void = () => {},
  // Every state by default: a filtered list refuses drags, and most specs here are about something else.
  shownStates: readonly RowState[] | null = ROW_STATES,
): Promise<SidebarView> {
  vi.stubGlobal(
    'steward',
    stubApi({
      read: () => Promise.resolve({ ok: true, workspaces }),
      mutate: (mutation) => {
        mutations.push(mutation)
        return Promise.resolve({ outcome: 'written' as const })
      },
    }),
  )
  const sidebar = newSidebar(onSelect)
  await sidebar.ready
  if (shownStates !== null) sidebar.setShownStates(shownStates)
  stubRects(sidebar)
  return sidebar
}

/** Opens the filter menu and picks `label`; the pick closes the menu, so no overlay outlives the spec. */
function toggleFilter(sidebar: SidebarView, label: string): void {
  ;(sidebar.el.querySelector('.sidebar-filter') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  const item = [...document.querySelectorAll('.file-tree-menu__item')].find((candidate) => candidate.textContent === label)
  if (item === undefined) throw new Error(`No filter item ${label}`)
  item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

describe('SidebarView state filter', () => {
  const three = () => [
    workspace({ id: 'a', name: 'a', path: '~/a' }),
    workspace({ id: 'b', name: 'b', path: '~/b' }),
    workspace({ id: 'p', name: 'p', path: '~/p', parked: true }),
  ]

  it('shows active and idle at launch and hides parked, and each pick toggles one state', async () => {
    const sidebar = await sidebarWith(three(), [], () => {}, null)
    pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
    const button = sidebar.el.querySelector('.sidebar-filter') as HTMLElement

    // `aria-pressed` is asserted both ways because the stylesheet's lit chip hangs off it too.
    expect(rowLabels(sidebar)).toEqual(['a', 'b'])
    expect(button.getAttribute('aria-pressed')).toBe('true')

    toggleFilter(sidebar, 'Parked')
    expect(rowLabels(sidebar)).toEqual(['a', 'b', 'p'])
    expect(button.getAttribute('aria-pressed')).toBe('false')

    toggleFilter(sidebar, 'Idle')
    expect(rowLabels(sidebar)).toEqual(['a', 'p'])
    toggleFilter(sidebar, 'Active')
    expect(rowLabels(sidebar)).toEqual(['p'])
    expect(isOverlayOpen()).toBe(false)
    sidebar.dispose()
  })

  it('says why the sidebar is blank when the filter hides every row, and offers the way out', async () => {
    const sidebar = await sidebarWith(three(), [], () => {}, ['active'])
    pushState({ running: [], attention: [], working: [], done: [], messages: {} })
    expect(rowLabels(sidebar)).toEqual([])
    const empty = sidebar.el.querySelector('.sidebar-empty')
    expect(empty).not.toBeNull()

    // The panel's own button is the way back, and it shows every state.
    const showAll = empty!.querySelector('button') as HTMLElement
    showAll.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowLabels(sidebar)).toEqual(['a', 'b', 'p'])
    expect(sidebar.el.querySelector('.sidebar-empty')).toBeNull()
    expect((sidebar.el.querySelector('.sidebar-filter') as HTMLElement).getAttribute('aria-pressed')).toBe('false')
    sidebar.dispose()
  })

  it('leaves the panel out while some row survives the filter', async () => {
    const sidebar = await sidebarWith(three(), [], () => {}, ['active'])
    pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
    expect(rowLabels(sidebar)).toEqual(['a'])
    expect(sidebar.el.querySelector('.sidebar-empty')).toBeNull()

    // The last running workspace exits: the panel appears without the filter being touched.
    pushState({ running: [], attention: [], working: [], done: [], messages: {} })
    expect(sidebar.el.querySelector('.sidebar-empty')).not.toBeNull()
    sidebar.dispose()
  })

  it('names itself for a screen reader, since the glyph is generated content', async () => {
    const sidebar = await sidebarWith(three(), [], () => {}, null)
    const button = sidebar.el.querySelector('.sidebar-filter') as HTMLElement
    expect(button.getAttribute('aria-label')).toBe('Filter workspaces by state')
    toggleFilter(sidebar, 'Parked')
    expect(button.getAttribute('aria-label')).toBe('Filter workspaces by state')
    sidebar.dispose()
  })

  it('refuses drags at launch, and allows them once every state is shown', async () => {
    const sidebar = await sidebarWith(three().slice(0, 2), [], () => {}, null)
    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual([null, null])
    toggleFilter(sidebar, 'Parked')
    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual(['true', 'true'])
    sidebar.dispose()
  })
})

describe('SidebarView reordering', () => {
  const three = [
    workspace({ id: 'a', name: 'a', path: '~/a' }),
    workspace({ id: 'b', name: 'b', path: '~/b' }),
    workspace({ id: 'c', name: 'c', path: '~/c' }),
  ]

  it('makes group and workspace rows draggable, and worktree rows not', async () => {
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'a', name: 'a', group: 'Work' }),
        workspace({ id: 'a1', name: 'a1', path: '~/a/1', parentID: 'a' }),
      ],
      [],
    )

    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual(['true', 'true', null])
    sidebar.dispose()
  })

  // The group header stands in for members a collapse never rendered, so the payload has to carry
  // ids that are not on screen.
  it('moves a whole group, collapsed members included, when its header is dragged', async () => {
    const mutations: Mutation[] = []
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'a', name: 'a', group: 'Work' }),
        workspace({ id: 'b', name: 'b', path: '~/b', group: 'Work' }),
        workspace({ id: 'c', name: 'c', path: '~/c' }),
      ],
      mutations,
    )

    // Rows: [Work header, a, b, c]. Dropping the header below c appends the group.
    dragRow(sidebar, 0, 3, 'bottom')

    expect(mutations).toEqual([{ op: 'moveRoots', ids: ['a', 'b'], beforeID: null, group: 'Work' }])
    sidebar.dispose()
  })

  // A group lands only on a section boundary, so the pointer's own gap is a request the drop
  // snaps past — and the line has to be drawn where it snapped to, not under the pointer.
  it('draws the group’s insertion line where the drop snapped, not under the pointer', async () => {
    const mutations: Mutation[] = []
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'a', name: 'a', group: 'Work' }),
        workspace({ id: 'b', name: 'b', path: '~/b', group: 'Work' }),
        workspace({ id: 'c', name: 'c', path: '~/c' }),
        workspace({ id: 'e', name: 'e', path: '~/e', group: 'Other' }),
      ],
      mutations,
    )
    // Rows: [Work header, a, b, c, Other header, e]. Other is dragged into the middle of Work.
    const rows = rowElements(sidebar)

    rows[4]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
    expect(dragOverWithTransfer(rows[1]!, 2 * ROW_HEIGHT - 4).dropEffect).toBe('move')
    expect(rows[2]!.classList.contains('sidebar-row--drop-above')).toBe(false)
    expect(rows[3]!.classList.contains('sidebar-row--drop-above')).toBe(true)

    // Over its own last row, where the drop is refused: no line, and a cursor that says so.
    expect(dragOverWithTransfer(rows[5]!, 5 * ROW_HEIGHT + 4).dropEffect).toBe('none')
    expect(sidebar.el.querySelectorAll('.sidebar-row--drop-above, .sidebar-row--drop-below')).toHaveLength(0)

    rows[1]!.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientY: 2 * ROW_HEIGHT - 4 }))
    expect(mutations).toEqual([{ op: 'moveRoots', ids: ['e'], beforeID: 'c', group: 'Other' }])
    sidebar.dispose()
  })

  // An order resolved against a filtered list anchors to rows that are not all rendered, and
  // would write a wrong order into the config.
  it('refuses the gesture entirely while the state filter hides a state', async () => {
    const mutations: Mutation[] = []
    // Grouped, so the group header is under the filter too — and a filter that hides no member
    // leaves `buildSidebarItems` returning a header deep-equal to the one already rendered, which
    // is only re-rendered at all because `canDrag()` is one of its row-key inputs.
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'a', name: 'a', group: 'Work' }),
        workspace({ id: 'b', name: 'b', path: '~/b', group: 'Work' }),
        workspace({ id: 'c', name: 'c', path: '~/c' }),
      ],
      mutations,
    )

    // Running, so the filter keeps every row on screen: the refusal is the draggability, not the
    // rows disappearing.
    pushState({ running: ['a', 'b', 'c'], attention: [], working: [], done: [], messages: {} })
    sidebar.setShownStates(["active"])
    stubRects(sidebar)
    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual([null, null, null, null])

    // Both gestures: a workspace row, and the group header the attribute has just come off.
    dragRow(sidebar, 3, 0, 'top')
    dragRow(sidebar, 0, 3, 'bottom')
    expect(mutations).toEqual([])
    sidebar.dispose()
  })

  it('refuses the gesture entirely after a failed read', async () => {
    const mutations: Mutation[] = []
    let ok = true
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () =>
          Promise.resolve(ok ? { ok: true as const, workspaces: three } : { ok: false as const, error: 'broken' }),
        mutate: (mutation) => {
          mutations.push(mutation)
          return Promise.resolve({ outcome: 'written' as const })
        },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    sidebar.setShownStates(ROW_STATES)
    stubRects(sidebar)
    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual(['true', 'true', 'true'])

    // The rows stay — the last good list is still rendered under the banner — but nothing may move.
    ok = false
    await sidebar.load()
    stubRects(sidebar)
    expect(sidebar.el.querySelector('.sidebar-banner')).not.toBeNull()
    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual([null, null, null])

    dragRow(sidebar, 2, 0, 'top')
    expect(mutations).toEqual([])
    sidebar.dispose()
  })

  it('sends exactly one moveRoots, with the ids, anchor and group resolveDrop returned', async () => {
    const mutations: Mutation[] = []
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'a', name: 'a', group: 'Work' }),
        workspace({ id: 'b', name: 'b', path: '~/b' }),
        workspace({ id: 'c', name: 'c', path: '~/c' }),
      ],
      mutations,
    )

    // Rows: [Work header, a, b, c]. Dropping c above b puts it in Work, in front of b.
    dragRow(sidebar, 3, 2, 'top')

    expect(mutations).toEqual([{ op: 'moveRoots', ids: ['c'], beforeID: 'b', group: 'Work' }])
    sidebar.dispose()
  })

  it('takes the insertion point from which half of the row the pointer is over', async () => {
    const mutations: Mutation[] = []
    const sidebar = await sidebarWith(three, mutations)

    dragRow(sidebar, 0, 2, 'top')
    dragRow(sidebar, 0, 2, 'bottom')

    expect(mutations).toEqual([
      { op: 'moveRoots', ids: ['a'], beforeID: 'c', group: null },
      { op: 'moveRoots', ids: ['a'], beforeID: null, group: null },
    ])
    sidebar.dispose()
  })

  it('writes nothing for a zero-distance drag', async () => {
    const mutations: Mutation[] = []
    const sidebar = await sidebarWith(three, mutations)

    dragRow(sidebar, 1, 1, 'top')
    dragRow(sidebar, 1, 1, 'bottom')

    expect(mutations).toEqual([])
    sidebar.dispose()
  })

  it('draws one insertion line while the drop is resolvable, and none while it is not', async () => {
    const sidebar = await sidebarWith(three, [])
    const rows = rowElements(sidebar)

    rows[0]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
    rows[2]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 2 * ROW_HEIGHT + 4 }))
    expect(sidebar.el.querySelectorAll('.sidebar-row--drop-above, .sidebar-row--drop-below')).toHaveLength(1)
    expect(rows[2]!.classList.contains('sidebar-row--drop-above')).toBe(true)

    // Back over its own gap, which resolves to nothing.
    rows[0]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 4 }))
    expect(sidebar.el.querySelectorAll('.sidebar-row--drop-above, .sidebar-row--drop-below')).toHaveLength(0)
    sidebar.dispose()
  })

  // The one position with no row to draw above: `to === items.length` has to mark the last row's
  // bottom edge instead.
  it('draws the line under the last row when the drop appends', async () => {
    const sidebar = await sidebarWith(three, [])
    const rows = rowElements(sidebar)

    rows[0]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
    rows[2]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 3 * ROW_HEIGHT - 4 }))

    expect(rows[2]!.classList.contains('sidebar-row--drop-below')).toBe(true)
    expect(sidebar.el.querySelectorAll('.sidebar-row--drop-above')).toHaveLength(0)
    sidebar.dispose()
  })

  // `config:changed` can land mid-gesture and rebuild `items`. A stored index would then name
  // whichever workspace had moved into that slot.
  it('moves the row the drag started on even when the list is rebuilt mid-gesture', async () => {
    const mutations: Mutation[] = []
    let list = three
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: list }),
        mutate: (mutation) => {
          mutations.push(mutation)
          return Promise.resolve({ outcome: 'written' as const })
        },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    sidebar.setShownStates(ROW_STATES)
    stubRects(sidebar)

    // Press on `c`, at index 2.
    rowElements(sidebar)[2]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
    // Someone else reorders the file: index 2 is now `b`.
    list = [three[0]!, three[2]!, three[1]!]
    await sidebar.load()
    stubRects(sidebar)
    const rows = rowElements(sidebar)
    rows[0]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 4 }))
    rows[0]!.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientY: 4 }))

    expect(mutations).toEqual([{ op: 'moveRoots', ids: ['c'], beforeID: 'a', group: null }])
    sidebar.dispose()
  })

  it('drops nothing when the dragged row leaves the list mid-gesture', async () => {
    const mutations: Mutation[] = []
    let list = three
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: list }),
        mutate: (mutation) => {
          mutations.push(mutation)
          return Promise.resolve({ outcome: 'written' as const })
        },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    stubRects(sidebar)

    rowElements(sidebar)[2]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
    list = [three[0]!, three[1]!]
    await sidebar.load()
    stubRects(sidebar)
    // Below the last row, which is a live insertion point for every row still in the list — so a
    // refusal here can only come from the dragged id being gone.
    const rows = rowElements(sidebar)
    const clientY = 2 * ROW_HEIGHT - 4
    rows[1]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY }))
    rows[1]!.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientY }))

    expect(mutations).toEqual([])
    sidebar.dispose()
  })
})

describe('SidebarView selection pushed from the main process', () => {
  async function sidebarWithPush(
    workspaces: Workspace[],
    onSelect: (workspace: Workspace | null) => void,
  ): Promise<{ sidebar: SidebarView; push: (id: string) => void }> {
    let handler: ((id: string, opensPullRequest: boolean) => void) | null = null
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces }),
        onSelect: (cb) => {
          handler = cb
          return () => {
            handler = null
          }
        },
      }),
    )
    const sidebar = newSidebar(onSelect)
    await sidebar.ready
    return { sidebar, push: (id: string, opensPullRequest = false) => handler?.(id, opensPullRequest) }
  }

  it('selects the pushed row', async () => {
    const onSelect = vi.fn()
    const { sidebar, push } = await sidebarWithPush(
      [workspace({ id: 'a', name: 'a' }), workspace({ id: 'b', name: 'b', path: '~/b' })],
      onSelect,
    )

    push('b')
    await tick()

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
    expect(sidebar.el.querySelectorAll('.sidebar-row--selected')).toHaveLength(1)
    sidebar.dispose()
  })

  // The push arrives a tick after the `config:changed` that the same write broadcast, so the
  // `load()` that event started has not resolved yet. Without the re-read in `selectFromMain` the
  // list still lacks the new id and the guard below it drops the selection: Add Workspace would add
  // a row and select nothing. The fixture has to change between the two reads for that to show.
  it('re-reads before it selects, so a row added a tick ago is already there', async () => {
    const before = [workspace({ id: 'a', name: 'a' })]
    const after = [...before, workspace({ id: 'b', name: 'b', path: '~/b' })]
    let reads = 0
    let handler: ((id: string, opensPullRequest: boolean) => void) | null = null
    const onSelect = vi.fn()
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => {
          reads += 1
          return Promise.resolve({ ok: true, workspaces: reads === 1 ? before : after })
        },
        onSelect: (cb) => {
          handler = cb
          return () => {}
        },
      }),
    )
    const sidebar = newSidebar(onSelect)
    await sidebar.ready
    expect(rowLabels(sidebar)).toEqual(['a'])

    handler!('b', false)
    await tick()

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
    expect(rowLabels(sidebar)).toEqual(['a', 'b'])
    sidebar.dispose()
  })

  it('ignores a push naming an id it does not have', async () => {
    const onSelect = vi.fn()
    const { sidebar, push } = await sidebarWithPush([workspace({ id: 'a', name: 'a' })], onSelect)

    push('nope')
    await tick()

    expect(onSelect).not.toHaveBeenCalled()
    expect(sidebar.el.querySelectorAll('.sidebar-row--selected')).toHaveLength(0)
    sidebar.dispose()
  })

  // An archived workspace is in the list but has no row, so selecting it would leave the workspace
  // column rendering something the sidebar does not show.
  it('ignores a push naming an archived workspace', async () => {
    const onSelect = vi.fn()
    const { sidebar, push } = await sidebarWithPush(
      [workspace({ id: 'a', name: 'a' }), workspace({ id: 'b', name: 'b', path: '~/b', archivedAt: 810644285 })],
      onSelect,
    )

    push('b')
    await tick()

    expect(onSelect).not.toHaveBeenCalled()
    sidebar.dispose()
  })
})

describe('the sidebar "+" (worktree creation)', () => {
  it('is absent when canMutate is false, though the row itself stays', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    let call = 0
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => {
          call += 1
          return call === 1
            ? Promise.resolve({ ok: true, workspaces: fixture })
            : Promise.resolve({ ok: false, error: 'boom' })
        },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-add-worktree')).not.toBeNull()

    await sidebar.load()

    expect(sidebar.el.textContent).toContain('steward')
    expect(sidebar.el.querySelector('.sidebar-add-worktree')).toBeNull()
    sidebar.dispose()
  })

  it('is absent for a remote workspace that is not a git repo, present for one that is', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward', remoteCommand: 'orb -m dev-vm' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const notGit = newSidebar()
    await notGit.ready
    await notGit.gitRepoIDsReady
    expect(notGit.el.querySelector('.sidebar-add-worktree')).toBeNull()
    notGit.dispose()

    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        gitRepos: () => Promise.resolve(['a']),
        logos: () => Promise.resolve({}),
      }),
    )
    const isGit = newSidebar()
    await isGit.ready
    await isGit.gitRepoIDsReady
    expect(isGit.el.querySelector('.sidebar-add-worktree')).not.toBeNull()
    isGit.dispose()
  })

  it('a plain click opens the sheet; a shift-click calls quickCreate and does not open the sheet', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const quickCreate = vi.fn(() => Promise.resolve(null))
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), worktrees: { quickCreate } }),
    )
    const sidebar = newSidebar()
    await sidebar.ready

    const button = sidebar.el.querySelector('.sidebar-add-worktree')!
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(document.querySelector('.new-worktree-sheet__panel')).not.toBeNull()
    expect(quickCreate).not.toHaveBeenCalled()
    document.querySelector('.new-worktree-sheet__cancel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(document.querySelector('.new-worktree-sheet__panel')).toBeNull()

    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    await tick()

    expect(quickCreate).toHaveBeenCalledWith('a')
    expect(document.querySelector('.new-worktree-sheet__panel')).toBeNull()
    sidebar.dispose()
  })

  // The `refusal === null` early-out in `showWorktreeRefusal` has no sheet, no
  // overlay and no backdrop to hide behind on the ⇧-click path — `creatingWorktreeParentIDs` is
  // per-parent, so a second row's "+" stays live while the first row's create is in flight, and
  // `worktreeRefusal` is one slot shared by every row. Driven through the real "+" click handlers
  // on two different rows (not a direct call to the private method), which is the only way this
  // race is actually reachable.
  it('keeps an earlier row’s refusal on screen when a later row’s quickCreate succeeds afterward', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'alpha' }),
      workspace({ id: 'b', name: 'beta', path: '~/beta' }),
    ]
    const resolvers = new Map<string, (value: string | null) => void>()
    const quickCreate = vi.fn(
      (parentID: string) =>
        new Promise<string | null>((resolve) => {
          resolvers.set(parentID, resolve)
        }),
    )
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), worktrees: { quickCreate } }),
    )
    const sidebar = newSidebar()
    await sidebar.ready

    const buttons = sidebar.el.querySelectorAll('.sidebar-add-worktree')
    buttons[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    buttons[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))

    expect(quickCreate).toHaveBeenCalledWith('a')
    expect(quickCreate).toHaveBeenCalledWith('b')

    resolvers.get('a')!('refused: taken')
    await tick()
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('refused: taken')

    resolvers.get('b')!(null)
    await tick()
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('refused: taken')
    sidebar.dispose()
  })

  // StopPropagation on the button's own click keeps it from also selecting the row —
  // without it the click would both add a worktree and reorder panes underneath the user.
  it('does not change the selection', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'b', name: 'other', path: '~/other' }),
    ]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready

    sidebar.el.querySelectorAll('.sidebar-row--workspace')[0]!.dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenCalledTimes(1)
    onSelect.mockClear()

    sidebar.el.querySelectorAll('.sidebar-add-worktree')[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(onSelect).not.toHaveBeenCalled()
    const selected = sidebar.el.querySelectorAll('.sidebar-row--selected')
    expect(selected).toHaveLength(1)
    expect(selected[0]!.textContent).toContain('steward')
    sidebar.dispose()
  })

  it('swaps the "+" for the spinner on exactly the row named in creatingParentIDs, and reverts when it leaves the set', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'b', name: 'other', path: '~/other' }),
    ]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const sidebar = newSidebar()
    await sidebar.ready
    expect(sidebar.el.querySelectorAll('.sidebar-add-worktree')).toHaveLength(2)
    expect(sidebar.el.querySelectorAll('.sidebar-add-worktree-spinner')).toHaveLength(0)

    pushWorktreeState({ creatingParentIDs: ['a'] })

    const remaining = sidebar.el.querySelectorAll('.sidebar-add-worktree')
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.closest('.sidebar-row')?.textContent).toContain('other')
    expect(sidebar.el.querySelectorAll('.sidebar-add-worktree-spinner')).toHaveLength(1)

    pushWorktreeState({ creatingParentIDs: [] })

    expect(sidebar.el.querySelectorAll('.sidebar-add-worktree')).toHaveLength(2)
    expect(sidebar.el.querySelectorAll('.sidebar-add-worktree-spinner')).toHaveLength(0)
    sidebar.dispose()
  })

  // The sheet opens with a prefilled name computed synchronously from the rows already in
  // `this.workspaces` — never awaiting `worktrees.usedNames` first.
  //
  // Every pool name but one is a child, so `nextSuggestedWorktreeName`'s exclusion set has
  // exactly one name left to draw — deterministic (`available.length === 1`, so `random()` cannot
  // change the outcome) without injecting a `random`. A weaker assertion (merely "not the one known
  // child") would still pass 41 times in 42 with the exclusion dropped entirely.
  it('opens the sheet with a synchronous prefill that excludes every one of the parent’s existing worktree children', async () => {
    const children = NAMES.slice(1).map((name, index) =>
      workspace({ id: `child-${index}`, name, path: `~/code/steward/${name}`, parentID: 'a' }),
    )
    const fixture = [workspace({ id: 'a', name: 'steward' }), ...children]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const sidebar = newSidebar()
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    document.querySelector('.new-worktree-sheet__tab')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const nameInput = document.querySelector(
      '.new-worktree-sheet__tab-content .new-worktree-sheet__field',
    ) as HTMLInputElement

    expect(nameInput.value).toBe(NAMES[0])
    sidebar.dispose()
  })

  // `parentPath` must be the *expanded* path — `NewWorktreeSheetOptions`'s own
  // doc says the Folder row's containment check is rooted at it. Typing the real, expanded parent
  // (`home` + the stored `~/…` path) plus a subpath must validate; it can only do that if the
  // sheet was handed the expanded form, not the raw `~/…` string.
  it('expands parentPath before handing it to the sheet, so a folder under the real parent validates', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward', path: '~/code/steward' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const sidebar = newSidebar()
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const folderInput = document.querySelector('.new-worktree-sheet__folder-row .new-worktree-sheet__field') as HTMLInputElement
    // stubApi's home is '/Users/test' — the correct expansion of '~/code/steward'.
    folderInput.value = '/Users/test/code/steward/sub'
    folderInput.dispatchEvent(new Event('input', { bubbles: true }))

    // The error line's text is static ("That folder is outside …"); only its visibility toggles.
    expect((document.querySelector('.new-worktree-sheet__error') as HTMLElement).hidden).toBe(true)
    sidebar.dispose()
  })

  // The Folder row (and with it, whether Create can even see a folder to root a plain
  // worktree at) is gated on isPlainWorktree, which the sidebar computes from gitRepoIDs.
  it('shows the Folder row for a non-git parent and hides it for a git repo', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const plain = newSidebar()
    await plain.ready
    plain.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(document.querySelector('.new-worktree-sheet__folder-row')).not.toBeNull()
    plain.dispose()

    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        gitRepos: () => Promise.resolve(['a']),
        logos: () => Promise.resolve({}),
      }),
    )
    const repo = newSidebar()
    await repo.ready
    await repo.gitRepoIDsReady
    repo.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(document.querySelector('.new-worktree-sheet__folder-row')).toBeNull()
    repo.dispose()
  })

  // The Existing tab's list has to come from `worktrees.existing(parentID)` — nothing else
  // proves the sheet isn't just handed a constant.
  it('feeds the Existing tab worktrees.existing(parentID) for the row that opened it', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const existing = vi.fn((parentID: string) =>
      Promise.resolve({
        type: 'worktrees' as const,
        worktrees: [{ path: `/found/${parentID}`, branch: 'found-branch' }],
      }),
    )
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        gitRepos: () => Promise.resolve(['a']),
        logos: () => Promise.resolve({}),
        worktrees: { existing },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    await sidebar.gitRepoIDsReady

    sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const existingTab = [...document.querySelectorAll('.new-worktree-sheet__tab')].find(
      (tab) => tab.textContent === 'Existing',
    )!
    existingTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()

    expect(existing).toHaveBeenCalledWith('a')
    expect(document.querySelector('.new-worktree-sheet__existing-branch')?.textContent).toBe('found-branch')
    sidebar.dispose()
  })

  // `loadExistingWorktrees` must stay lazy — no call at sheet-open time, one call
  // per Existing-tab visit, not a cached promise from the first visit. Hoisting the IPC call out of
  // the closure (`const p = worktrees.existing(id); loadExistingWorktrees: () => p`) would still
  // feed the sheet a real result and pass `newWorktreeSheet.test.ts`'s own coverage, so only a call
  // count taken at each of these three points pins it.
  it('does not call worktrees.existing until the Existing tab is visited, and re-reads on every later visit', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const existing = vi.fn(() => Promise.resolve({ type: 'unavailable' as const, message: 'x' }))
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        gitRepos: () => Promise.resolve(['a']),
        logos: () => Promise.resolve({}),
        worktrees: { existing },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    await sidebar.gitRepoIDsReady

    sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(existing).not.toHaveBeenCalled()

    const tabs = () => [...document.querySelectorAll('.new-worktree-sheet__tab')]
    const existingTab = tabs().find((tab) => tab.textContent === 'Existing')!
    const blankTab = tabs().find((tab) => tab.textContent === 'Blank')!

    existingTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(existing).toHaveBeenCalledTimes(1)

    // A worktree made in a terminal while the sheet sits open has to appear on the next visit
    // (`newWorktreeSheet.ts:294-295`) — a cached promise from the first visit would never learn of it.
    blankTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    existingTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(existing).toHaveBeenCalledTimes(2)

    sidebar.dispose()
  })

  // The "+"'s presence entry in rowKey is nearly redundant with canDrag()/gitRepoIDs — it is
  // load-bearing only for a config edit that flips `remoteCommand` alone, with the git status and
  // canMutate unchanged, which is the case this drives.
  it('updates the "+" when a reload changes only remoteCommand, with git status and canMutate unchanged', async () => {
    const before = [workspace({ id: 'a', name: 'steward', remoteCommand: null })]
    const after = [workspace({ id: 'a', name: 'steward', remoteCommand: 'orb -m dev-vm' })]
    let call = 0
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => {
          call += 1
          return Promise.resolve({ ok: true, workspaces: call === 1 ? before : after })
        },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-add-worktree')).not.toBeNull()

    await sidebar.load()

    expect(sidebar.el.querySelector('.sidebar-add-worktree')).toBeNull()
    sidebar.dispose()
  })
})

// The never-settling-promise adapter (`usedNamesPromise`) is gone — `null` ("could
// not tell") now passes straight through `NewWorktreeSheetOptions.loadUsedNames`, typed
// `() => Promise<UsedNames>`. That the *production* call site actually hands the sheet `null`
// rather than an asserted-empty `Set` is proven in `sidebarUsedNamesWiring.test.ts`, which mocks
// `openNewWorktreeSheet` to capture the real closure and call it directly — the label can't tell
// the two apart, so this is the only place the distinction is observable.

describe('the worktree error alert', () => {
  it('renders a flow error; OK calls dismissError; a second queued error stays visible after the first is dismissed', async () => {
    const dismissError = vi.fn()
    vi.stubGlobal('steward', stubApi({ worktrees: { dismissError } }))
    const sidebar = newSidebar()
    await sidebar.ready

    pushWorktreeState({ errors: ['first failure', 'second failure'] })
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('first failure')

    sidebar.el.querySelector('.viewer-alert__button--cancel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(dismissError).toHaveBeenCalledOnce()

    // The stub doesn't drop the queue's own head itself — simulate main re-pushing the state with
    // the oldest error gone, the way `worktrees:dismissError` really behaves.
    pushWorktreeState({ errors: ['second failure'] })
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('second failure')
    sidebar.dispose()
  })

  // Dismissal must route to the source actually showing. Getting this wrong (routing every
  // OK through dismissError) leaves `worktreeRefusal` set forever — `renderWorktreeAlert` early-
  // returns on an unchanged message, so the alert would never close again.
  it('OK on a local refusal closes the alert without calling dismissError', async () => {
    const dismissError = vi.fn()
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const quickCreate = vi.fn(() => Promise.resolve('refused: taken'))
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        worktrees: { quickCreate, dismissError },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready

    sidebar.el
      .querySelector('.sidebar-add-worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    await tick()
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('refused: taken')

    sidebar.el.querySelector('.viewer-alert__button--cancel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(sidebar.el.querySelector('.viewer-alert')).toBeNull()
    expect(dismissError).not.toHaveBeenCalled()
    sidebar.dispose()
  })

  // A local refusal shows ahead of an already-queued flow error — direct
  // feedback for the click just made, not silenced behind background noise — and dismissing it
  // (not calling dismissError) reveals the queued one underneath.
  it('shows a local refusal ahead of a queued flow error, and dismissing it reveals the queued one', async () => {
    const dismissError = vi.fn()
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const quickCreate = vi.fn(() => Promise.resolve('refused: taken'))
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        worktrees: { quickCreate, dismissError },
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready

    pushWorktreeState({ errors: ['queued flow error'] })
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('queued flow error')

    sidebar.el
      .querySelector('.sidebar-add-worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    await tick()
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('refused: taken')

    sidebar.el.querySelector('.viewer-alert__button--cancel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(dismissError).not.toHaveBeenCalled()
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe('queued flow error')
    sidebar.dispose()
  })

  // `registerOverlay`/`unregister` must balance — a leak here is module state shared across
  // this whole test file, not just this sidebar instance.
  it('balances the alert’s overlay registration: open while shown, closed once dismissed', async () => {
    vi.stubGlobal('steward', stubApi({}))
    const sidebar = newSidebar()
    await sidebar.ready
    expect(isOverlayOpen()).toBe(false)

    pushWorktreeState({ errors: ['boom'] })
    expect(isOverlayOpen()).toBe(true)

    sidebar.el.querySelector('.viewer-alert__button--cancel')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    pushWorktreeState({ errors: [] })
    expect(isOverlayOpen()).toBe(false)
    sidebar.dispose()
  })

  // `rebuild()` and `load()` both bail on `this.disposed`; the refusal path must too, or a
  // promise landing after teardown re-appends an alert to a detached root and leaks the overlay
  // registration `isOverlayOpen()` shares across this whole test file.
  it('ignores a create refusal that lands after dispose, leaking neither the alert nor the overlay registration', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    let resolveCreate: ((value: string | null) => void) | undefined
    const create = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          resolveCreate = resolve
        }),
    )
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), worktrees: { create } }),
    )
    const sidebar = newSidebar()
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    document.querySelector('.new-worktree-sheet__tab')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const nameInput = document.querySelector(
      '.new-worktree-sheet__tab-content .new-worktree-sheet__field',
    ) as HTMLInputElement
    nameInput.value = 'my-worktree'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('.new-worktree-sheet__confirm')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    sidebar.dispose()
    resolveCreate!('refused after dispose')
    await tick()

    expect(sidebar.el.querySelector('.viewer-alert')).toBeNull()
    expect(isOverlayOpen()).toBe(false)
  })

  it('does not dismiss on an outside click; Escape dismisses through the same path OK uses', async () => {
    const dismissError = vi.fn()
    vi.stubGlobal('steward', stubApi({ worktrees: { dismissError } }))
    const sidebar = newSidebar()
    await sidebar.ready
    pushWorktreeState({ errors: ['boom'] })

    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(sidebar.el.querySelector('.viewer-alert')).not.toBeNull()
    expect(dismissError).not.toHaveBeenCalled()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(dismissError).toHaveBeenCalledOnce()
    sidebar.dispose()
  })

  it('Copy puts the shown message on the clipboard, unconditionally', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    vi.stubGlobal('steward', stubApi({}))
    const sidebar = newSidebar()
    await sidebar.ready
    pushWorktreeState({ errors: ['run: git worktree remove --force /path'] })

    sidebar.el.querySelector('.viewer-alert__button:not(.viewer-alert__button--cancel)')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    )

    expect(writeText).toHaveBeenCalledWith('run: git worktree remove --force /path')
    sidebar.dispose()
  })

  it('renders the alert with the exact message from a create refusal', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const create = vi.fn(() => Promise.resolve("Can't create a worktree: unknown workspace."))
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), worktrees: { create } }),
    )
    const sidebar = newSidebar()
    await sidebar.ready

    sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    // Blank is the first tab; the sheet opens on Prompt (f-122), so it has to be picked explicitly.
    document.querySelector('.new-worktree-sheet__tab')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const nameInput = document.querySelector(
      '.new-worktree-sheet__tab-content .new-worktree-sheet__field',
    ) as HTMLInputElement
    nameInput.value = 'my-worktree'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('.new-worktree-sheet__confirm')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()

    expect(create).toHaveBeenCalledWith('a', { kind: 'blank', name: 'my-worktree' }, '')
    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      "Can't create a worktree: unknown workspace.",
    )
    sidebar.dispose()
  })

  it('renders the alert with the exact message from a quickCreate refusal', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const quickCreate = vi.fn(() => Promise.resolve("Can't create a worktree: invalid request."))
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), worktrees: { quickCreate } }),
    )
    const sidebar = newSidebar()
    await sidebar.ready

    sidebar.el
      .querySelector('.sidebar-add-worktree')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    await tick()

    expect(sidebar.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      "Can't create a worktree: invalid request.",
    )
    sidebar.dispose()
  })

  // The rename refusal is covered in sidebarMenu.test.ts ("worktree row Rename…" ›
  // "seeds the field from the branch cache, calls worktrees.rename with the trimmed name, and
  // shows a refusal"), which drives it through the row menu that produces it.
})

// `archivingIDs` and `removingIDs` are keyed by the worktree's own id,
// unlike `creatingParentIDs`, and both have to be in `rowKey` — the reconcile reuses a row whose
// key is unchanged, so a flag that only `buildRow` reads would never appear.
describe('the worktree row spinner', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    workspace({ id: 'a2', name: 'other', path: '~/code/steward/other', parentID: 'a' }),
  ]

  async function open(): Promise<SidebarView> {
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const sidebar = newSidebar()
    await sidebar.ready
    return sidebar
  }

  function spinningRows(sidebar: SidebarView): string[] {
    return [...sidebar.el.querySelectorAll('.sidebar-row-spinner')].map(
      (el) => el.closest('.sidebar-row')?.textContent ?? '',
    )
  }

  it('spins the archiving row only, and stops when the id leaves the set', async () => {
    const sidebar = await open()
    expect(spinningRows(sidebar)).toEqual([])

    pushWorktreeState({ archivingIDs: ['a1'] })
    expect(spinningRows(sidebar)).toEqual(['fix'])

    pushWorktreeState({ archivingIDs: [] })
    expect(spinningRows(sidebar)).toEqual([])
    sidebar.dispose()
  })

  it('spins the removing row only, and stops when the id leaves the set', async () => {
    const sidebar = await open()

    pushWorktreeState({ removingIDs: ['a2'] })
    expect(spinningRows(sidebar)).toEqual(['other'])

    pushWorktreeState({ removingIDs: [] })
    expect(spinningRows(sidebar)).toEqual([])
    sidebar.dispose()
  })
})

/**
 * Auto-pull's glyph (f-171). Same `rowKey` rule as the spinners above: the reconcile reuses a
 * row whose key is unchanged, so a status only `buildRow` reads would never appear — and a *changed
 * failure message* would keep showing the stale tooltip, which is the only thing that says why the
 * branch isn't current.
 */
describe('the auto-pull glyph', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  async function open(): Promise<SidebarView> {
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const sidebar = newSidebar()
    await sidebar.ready
    return sidebar
  }

  function badges(sidebar: SidebarView): Array<{ row: string; title: string }> {
    return [...sidebar.el.querySelectorAll('.sidebar-auto-pull-badge')].map((el) => ({
      row: el.closest('.sidebar-row')?.querySelector('.sidebar-name')?.textContent ?? '',
      title: el.getAttribute('title') ?? '',
    }))
  }

  it('appears on the named row only, changes with the message, and clears', async () => {
    const sidebar = await open()
    expect(badges(sidebar)).toEqual([])

    pushAutoPullState({ a1: { kind: 'failed', message: 'first failure' } })
    expect(badges(sidebar)).toEqual([{ row: 'fix', title: 'first failure' }])

    pushAutoPullState({ a1: { kind: 'failed', message: 'second failure' } })
    expect(badges(sidebar)).toEqual([{ row: 'fix', title: 'second failure' }])

    pushAutoPullState({})
    expect(badges(sidebar)).toEqual([])
    sidebar.dispose()
  })

  it('shows the in-progress glyph on a workspace row while its pull runs', async () => {
    const sidebar = await open()

    pushAutoPullState({ a: { kind: 'inProgress' } })

    const badge = sidebar.el.querySelector('.sidebar-auto-pull-badge')
    expect(badge?.classList.contains('codicon-sync')).toBe(true)
    expect(badge?.closest('.sidebar-row')?.querySelector('.sidebar-name')?.textContent).toBe('steward')
    sidebar.dispose()
  })
})

// Archiving a dirty worktree keeps it on disk but starts the retention clock that
// force-discards its uncommitted work a week later, so it asks first
// (`WorkspaceListView.swift:946-975`).
describe('the dirty-archive confirmation', () => {
  const dirty = workspace({ id: 'a1', name: 'fix-thing', path: '~/code/steward/fix', parentID: 'a' })
  const fixture = [workspace({ id: 'a', name: 'steward' }), dirty]

  // Disposed here rather than at the end of each test: this overlay registers a document-wide
  // Escape handler, so a test that fails before its own `dispose()` would leave one bound and turn
  // every later case in this block red for a reason that is not its own.
  const opened: SidebarView[] = []
  afterEach(() => {
    for (const sidebar of opened.splice(0)) sidebar.dispose()
  })

  async function open(overrides: Parameters<typeof stubApi>[0]['worktrees'] = {}): Promise<SidebarView> {
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), worktrees: overrides }),
    )
    const sidebar = newSidebar()
    opened.push(sidebar)
    await sidebar.ready
    return sidebar
  }

  /** `newSidebar` never attaches to `document.body`, so every query is rooted at the view. */
  function alertButton(sidebar: SidebarView, label: string): HTMLElement {
    const button = [...sidebar.el.querySelectorAll('.viewer-alert__button')].find((el) => el.textContent === label)
    expect(button, `expected a "${label}" button`).toBeDefined()
    return button as HTMLElement
  }

  function alertMessage(sidebar: SidebarView): string {
    return sidebar.el.querySelector('.viewer-alert__message')?.textContent ?? ''
  }

  it('names the worktree and carries both paragraphs, the terminal-history caveat included', async () => {
    const sidebar = await open()

    pushWorktreeState({ confirmingDirtyArchive: dirty })

    expect(sidebar.el.querySelector('.viewer-alert__title')?.textContent).toBe(
      'Archive worktree with uncommitted changes?',
    )
    const message = alertMessage(sidebar)
    expect(message).toContain(
      '"fix-thing" has uncommitted changes. It stays on disk while archived, but archived worktrees are ' +
        'permanently deleted after 1 week — discarding those changes. Commit first if you want to keep them.',
    )
    expect(message).toContain(
      'Archiving also discards its terminal history. The pane layout, open files, and the Claude ' +
        'conversation come back on unarchive.',
    )
    sidebar.dispose()
  })

  it('advances the queue on Cancel, without archiving anything', async () => {
    const advanceDirtyArchive = vi.fn()
    const commitArchive = vi.fn(() => Promise.resolve(null))
    const sidebar = await open({ advanceDirtyArchive, commitArchive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    alertButton(sidebar, 'Cancel').dispatchEvent(new Event('click', { bubbles: true }))

    expect(advanceDirtyArchive).toHaveBeenCalledTimes(1)
    expect(commitArchive).not.toHaveBeenCalled()
    sidebar.dispose()
  })

  // One click, one call: main commits *and* advances (`worktrees:archive`'s `commit` argument),
  // because a renderer-side advance would race the push that unmounts this overlay.
  it('commits through the channel that also advances the queue, on Archive', async () => {
    const advanceDirtyArchive = vi.fn()
    const commitArchive = vi.fn(() => Promise.resolve(null))
    const archive = vi.fn(() => Promise.resolve(null))
    const sidebar = await open({ advanceDirtyArchive, commitArchive, archive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    alertButton(sidebar, 'Archive').dispatchEvent(new Event('click', { bubbles: true }))

    expect(commitArchive.mock.calls).toEqual([['a1']])
    expect(archive).not.toHaveBeenCalled()
    expect(advanceDirtyArchive).not.toHaveBeenCalled()
    sidebar.dispose()
  })

  it('advances the queue on Escape', async () => {
    const advanceDirtyArchive = vi.fn()
    const sidebar = await open({ advanceDirtyArchive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(advanceDirtyArchive).toHaveBeenCalledTimes(1)
    sidebar.dispose()
  })

  it('advances the queue on a backdrop click, but not on a click inside the alert', async () => {
    const advanceDirtyArchive = vi.fn()
    const sidebar = await open({ advanceDirtyArchive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    sidebar.el.querySelector('.viewer-alert')!.dispatchEvent(new Event('click', { bubbles: true }))
    expect(advanceDirtyArchive).not.toHaveBeenCalled()

    sidebar.el.querySelector('.sidebar-alert-backdrop')!.dispatchEvent(new Event('click', { bubbles: true }))

    expect(advanceDirtyArchive).toHaveBeenCalledTimes(1)
    sidebar.dispose()
  })

  // The queue's own promotion is `WorktreeFlows`'s; what is tested here is that the overlay follows
  // it — a second worktree pushed into the same slot must re-render, not sit on the first's name.
  it('shows the next queued worktree once the first is dismissed', async () => {
    const second = workspace({ id: 'a2', name: 'other-thing', path: '~/code/steward/other', parentID: 'a' })
    const sidebar = await open()

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    expect(alertMessage(sidebar)).toContain('"fix-thing"')

    pushWorktreeState({ confirmingDirtyArchive: second })

    expect(sidebar.el.querySelectorAll('.viewer-alert')).toHaveLength(1)
    expect(alertMessage(sidebar)).toContain('"other-thing"')

    pushWorktreeState({ confirmingDirtyArchive: null })
    expect(sidebar.el.querySelectorAll('.viewer-alert')).toHaveLength(0)
    sidebar.dispose()
  })

  // The refusal is kept, not dropped, and surfaces the moment the confirmation clears — the
  // one-backdrop guard below is what holds it back until then.
  it('shows a refusal from the commit, once the confirmation it was answered on clears', async () => {
    const commitArchive = vi.fn(() => Promise.resolve("Can't archive the worktree: unknown workspace."))
    const sidebar = await open({ commitArchive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    alertButton(sidebar, 'Archive').dispatchEvent(new Event('click', { bubbles: true }))
    await tick()

    pushWorktreeState({ confirmingDirtyArchive: null })

    expect(alertMessage(sidebar)).toBe("Can't archive the worktree: unknown workspace.")
  })

  // The one-backdrop guard has two arms, and the test below drives only the *flow error* one. This is
  // the other: the local refusal slot, set by the confirmation's own Archive button. The path is
  // real — `worktrees:archive` refuses an invalid id, an unreadable config or an unknown workspace
  // *before* it commits or advances, so no push clears the confirmation while `.then` sets the
  // refusal and re-renders. Two backdrops at one z-index is exactly what the guard forbids.
  it('keeps one backdrop when the commit it was answered on refuses while it is still up', async () => {
    const commitArchive = vi.fn(() => Promise.resolve("Can't archive the worktree: unknown workspace."))
    const sidebar = await open({ commitArchive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    alertButton(sidebar, 'Archive').dispatchEvent(new Event('click', { bubbles: true }))
    await tick()

    expect(sidebar.el.querySelectorAll('.sidebar-alert-backdrop')).toHaveLength(1)
    expect(alertMessage(sidebar)).toContain('"fix-thing"')
  })

  // Both surfaces are `.sidebar-alert-backdrop` at one z-index, so the queued error stays
  // unmounted — never just hidden under the confirmation — until the confirmation clears; only one
  // backdrop, and one Escape handler, is ever up at a time.
  it('hides the queued worktree error while a confirmation is up, and brings it back after', async () => {
    const advanceDirtyArchive = vi.fn()
    const sidebar = await open({ advanceDirtyArchive })

    pushWorktreeState({ errors: ['boom'] })
    expect(alertMessage(sidebar)).toBe('boom')

    pushWorktreeState({ errors: ['boom'], confirmingDirtyArchive: dirty })

    expect(sidebar.el.querySelectorAll('.sidebar-alert-backdrop')).toHaveLength(1)
    expect(alertMessage(sidebar)).toContain('"fix-thing"')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(advanceDirtyArchive).toHaveBeenCalledTimes(1)

    pushWorktreeState({ errors: ['boom'], confirmingDirtyArchive: null })

    expect(alertMessage(sidebar)).toBe('boom')
  })

  it('takes the overlay down with the sidebar', async () => {
    const sidebar = await open()
    pushWorktreeState({ confirmingDirtyArchive: dirty })
    expect(isOverlayOpen()).toBe(true)

    sidebar.dispose()

    expect(sidebar.el.querySelector('.sidebar-alert-backdrop')).toBeNull()
    expect(isOverlayOpen()).toBe(false)
  })
})

/**
 * The PR line, the PR icon's CI tint, the caption author, the approval glyph and the recheck spinner all come from
 * pushed maps. The reconcile reuses a row whose key is unchanged, so each input the row reads has to
 * be in `rowKey`: a push that changes only that input must re-render the row.
 */
describe('the worktree row pull request', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a', workStatus: 'waitingForCI' }),
  ]
  const ME = { [loginHostKey('gh', null)]: 'me' }

  function pullRequest(overrides: Partial<WorktreePullRequest> = {}): WorktreePullRequest {
    return { number: 42, title: 'Add the dot', url: 'https://github.com/o/steward/pull/42', headRefName: 'fix', state: 'OPEN', isDraft: false, author: { login: 'alice' }, ...overrides }
  }

  function poll(overrides: Partial<WorktreeCIPoll> = {}): WorktreeCIPoll {
    return { pullRequest: pullRequest(), ciStatus: null, reviews: [], reviewRequests: [], checkCounts: countChecks([]), ...overrides }
  }

  const approvedByMe = [{ author: { login: 'me' }, state: 'APPROVED', submittedAt: '2026-09-01T10:00:00Z' }]

  async function open(overrides: Parameters<typeof stubApi>[0] = {}): Promise<SidebarView> {
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), ...overrides }))
    const sidebar = newSidebar()
    await sidebar.ready
    await tick()
    return sidebar
  }

  function worktreeRowEl(sidebar: SidebarView): Element {
    return sidebar.el.querySelector('.sidebar-row--worktree')!
  }

  afterEach(() => {
    pullRequestHandlers.clear()
    ciPollHandlers.clear()
    viewerLoginHandlers.clear()
  })

  it('shows the discovered PR, then the poll PR over it — a merged poll shadowing a discovered open PR', async () => {
    const sidebar = await open()
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-row__pr')).toBeNull()

    push(pullRequestHandlers, { a1: pullRequest() })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-number')?.textContent).toBe('#42')
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-badge')).toBeNull()

    push(ciPollHandlers, { a1: poll({ pullRequest: pullRequest({ state: 'MERGED' }) }) })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-badge')?.textContent).toBe('Merged')
    sidebar.dispose()
  })

  it('re-renders when only the PR changes', async () => {
    const sidebar = await open()
    push(pullRequestHandlers, { a1: pullRequest() })
    push(pullRequestHandlers, { a1: pullRequest({ title: 'Renamed' }) })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-title')?.textContent).toBe('Renamed')
    sidebar.dispose()
  })

  it('re-renders when only the CI status changes', async () => {
    const sidebar = await open()
    push(ciPollHandlers, { a1: poll({ ciStatus: 'running' }) })
    push(ciPollHandlers, { a1: poll({ ciStatus: 'failed' }) })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-ci-icon--failed')).not.toBeNull()
    sidebar.dispose()
  })

  it('shows the author before the login lands', async () => {
    const sidebar = await open()
    push(ciPollHandlers, { a1: poll() })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-author')?.textContent).toBe('alice')
    sidebar.dispose()
  })

  it('shows no approval until the login lands after the poll, then replaces the work status', async () => {
    const sidebar = await open()
    push(ciPollHandlers, { a1: poll({ reviews: approvedByMe }) })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-approval-badge')).toBeNull()
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-work-status-badge')).not.toBeNull()

    push(viewerLoginHandlers, ME)
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-approval-badge--byViewer')).not.toBeNull()
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-work-status-badge')).toBeNull()
    sidebar.dispose()
  })

  it('re-renders when only the approval changes', async () => {
    const sidebar = await open()
    push(viewerLoginHandlers, ME)
    push(ciPollHandlers, { a1: poll({ pullRequest: pullRequest({ author: { login: 'me' } }) }) })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-approval-badge')).toBeNull()

    // The login, the PR and the CI status are unchanged; only the reviews approve now.
    push(ciPollHandlers, {
      a1: poll({ pullRequest: pullRequest({ author: { login: 'me' } }), reviews: [{ author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-09-01T10:00:00Z' }] }),
    })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-approval-badge--ofViewersPullRequest')).not.toBeNull()
    sidebar.dispose()
  })

  it('re-renders when only the work status changes', async () => {
    let list = fixture
    const changed = new Set<() => void>()
    const sidebar = await open({
      read: () => Promise.resolve({ ok: true, workspaces: list }),
      onChanged: (cb) => {
        changed.add(cb)
        return () => changed.delete(cb)
      },
    })
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-work-status-badge')).not.toBeNull()

    list = fixture.map((entry) => (entry.id === 'a1' ? { ...entry, workStatus: null } : entry))
    for (const cb of [...changed]) cb()
    await tick()
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-work-status-badge')).toBeNull()
    sidebar.dispose()
  })

  it('shows the recheck spinner while Check PR State runs, and clears it when it resolves', async () => {
    let finish!: () => void
    const recheckPullRequest = vi.fn((_id: string) => new Promise<void>((resolve) => (finish = resolve)))
    const sidebar = await open({ recheckPullRequest, branches: () => Promise.resolve({ a1: 'fix' }) })
    document.body.append(sidebar.el)
    worktreeRowEl(sidebar).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    const item = [...document.querySelectorAll('.file-tree-menu__item')].find((candidate) => candidate.textContent === 'Check PR State')
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 30 }))

    expect(recheckPullRequest).toHaveBeenCalledWith('a1')
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-recheck-spinner')).not.toBeNull()

    // A second pick while the first runs starts nothing, so the first cannot end the second's spinner.
    worktreeRowEl(sidebar).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    ;[...document.querySelectorAll('.file-tree-menu__item')]
      .find((candidate) => candidate.textContent === 'Check PR State')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 30 }))
    expect(recheckPullRequest).toHaveBeenCalledOnce()

    finish()
    await tick()
    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-recheck-spinner')).toBeNull()
    sidebar.dispose()
    document.body.replaceChildren()
  })

  it('ends the recheck spinner when the bridge call rejects', async () => {
    const sidebar = await open({ recheckPullRequest: () => Promise.reject(new Error('no handler')), branches: () => Promise.resolve({ a1: 'fix' }) })
    document.body.append(sidebar.el)
    worktreeRowEl(sidebar).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    ;[...document.querySelectorAll('.file-tree-menu__item')]
      .find((candidate) => candidate.textContent === 'Check PR State')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 30 }))
    await tick()

    expect(worktreeRowEl(sidebar).querySelector('.sidebar-pr-recheck-spinner')).toBeNull()
    sidebar.dispose()
    document.body.replaceChildren()
  })
})

/**
 * The hover sheet's wiring (g-106). Delegated from the list rather than bound per row, so these go
 * through `mouseover` on a row's child exactly as a real pointer does.
 */
describe('the worktree hover sheet', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  function pullRequest(): WorktreePullRequest {
    return { number: 42, title: 'Add the dot', url: 'https://github.com/o/steward/pull/42', headRefName: 'fix', state: 'OPEN', isDraft: true, author: { login: 'alice' } }
  }

  async function open(overrides: Parameters<typeof stubApi>[0] = {}): Promise<SidebarView> {
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), ...overrides }))
    const sidebar = newSidebar()
    await sidebar.ready
    await tick()
    document.body.append(sidebar.el)
    return sidebar
  }

  /** A `mouseover` on the row's name, the way a pointer entering the row produces one. */
  function hover(sidebar: SidebarView, selector: string): void {
    const row = sidebar.el.querySelector(selector)!
    row.querySelector('.sidebar-name')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  }

  const sheet = (): Element | null => document.querySelector('.worktree-sheet')

  afterEach(() => {
    vi.useRealTimers()
    pullRequestHandlers.clear()
    ciPollHandlers.clear()
    document.body.replaceChildren()
  })

  it('shows the branch, the PR and the check tally after the delay', async () => {
    const sidebar = await open({ branches: () => Promise.resolve({ a1: 'fix/the-dot' }) })
    vi.useFakeTimers()
    push(pullRequestHandlers, { a1: pullRequest() })
    push(ciPollHandlers, {
      a1: {
        pullRequest: pullRequest(),
        ciStatus: 'passed',
        reviews: [{ author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-09-01T10:00:00Z' }],
        reviewRequests: [{ name: 'carol', team: false }],
        checkCounts: { passed: 6, running: 0, failed: 0, total: 6 },
      },
    })

    hover(sidebar, '.sidebar-row--worktree')
    expect(sheet()).toBeNull()

    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()?.querySelector('.worktree-sheet__branch')?.textContent).toBe('fix/the-dot')
    expect(sheet()?.querySelector('.worktree-sheet__pr-number')?.textContent).toBe('#42')
    expect([...sheet()!.querySelectorAll('.worktree-sheet__badge')].map((badge) => badge.textContent)).toEqual(['Open', 'Draft'])
    expect(sheet()?.querySelector('.worktree-sheet__checks')?.textContent).toBe('6/6 checks')
    expect([...sheet()!.querySelectorAll('.worktree-sheet__reviewer')].map((chip) => chip.textContent)).toEqual(['bobapproved', 'carolpending'])
    sidebar.dispose()
  })

  it('shows what Claude reported, and follows a new report while the card is open', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    pushState({ running: ['a1'], attention: ['a1'], working: [], done: [], messages: { a1: 'answer: red or blue?' } })
    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()?.querySelector('.worktree-sheet__claude')?.textContent).toBe('answer: red or blue?')

    pushState({ running: ['a1'], attention: [], working: [], done: [], messages: {} })
    expect(sheet()).not.toBeNull()
    expect(sheet()?.querySelector('.worktree-sheet__claude')).toBeNull()
    sidebar.dispose()
  })

  // Only worktrees have one — and a pointer that crosses a workspace row on its way out must take
  // the card away rather than leave it hanging over the panes.
  it('shows nothing for a workspace row, and closes an open card when the pointer reaches one', async () => {
    const sidebar = await open()
    vi.useFakeTimers()

    hover(sidebar, '.sidebar-row--workspace')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).toBeNull()

    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    hover(sidebar, '.sidebar-row--workspace')
    expect(sheet()).not.toBeNull()
    vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS)
    expect(sheet()).toBeNull()
    sidebar.dispose()
  })

  /**
   * A rebuild runs on every status change and every process exit, and replaces any row whose key moved. The
   * card measures the row it hangs off, and a detached element reports an all-zero rectangle — so
   * a card that did not follow the rebuild would jump to the window's top-left corner showing the
   * data it was drawn with.
   */
  it('re-reads and re-anchors an open card when the row is rebuilt under it', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()?.querySelector('.worktree-sheet__pr-number')).toBeNull()

    const before = sidebar.el.querySelector('.sidebar-row--worktree')
    push(pullRequestHandlers, { a1: pullRequest() })

    expect(sidebar.el.querySelector('.sidebar-row--worktree')).not.toBe(before)
    expect(sheet()?.querySelector('.worktree-sheet__pr-number')?.textContent).toBe('#42')
    sidebar.dispose()
  })

  it('closes the card when the worktree it describes leaves the list', async () => {
    let list = fixture
    const changed = new Set<() => void>()
    const sidebar = await open({
      read: () => Promise.resolve({ ok: true, workspaces: list }),
      onChanged: (cb: () => void) => {
        changed.add(cb)
        return () => changed.delete(cb)
      },
    })
    vi.useFakeTimers()
    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    list = [fixture[0]!]
    for (const cb of [...changed]) cb()
    await vi.runAllTimersAsync()

    expect(sidebar.el.querySelectorAll('.sidebar-row--worktree')).toHaveLength(0)
    expect(sheet()).toBeNull()
    sidebar.dispose()
  })

  it('closes the card when the row menu opens over it', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    sidebar.el
      .querySelector('.sidebar-row--worktree')!
      .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))

    expect(document.querySelector('.file-tree-menu')).not.toBeNull()
    expect(sheet()).toBeNull()
    sidebar.dispose()
  })

  it('closes the card after the grace period when the pointer leaves the list', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    sidebar.el.querySelector('.sidebar-list')!.dispatchEvent(new MouseEvent('mouseleave'))
    vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS)

    expect(sheet()).toBeNull()
    sidebar.dispose()
  })

  // The card is positioned against a row's viewport rectangle, so a scroll leaves it pointing at
  // nothing. `.sidebar` is the scrollport, not `.sidebar-list`.
  it('closes the card when the sidebar scrolls', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    sidebar.el.dispatchEvent(new Event('scroll'))

    expect(sheet()).toBeNull()
    sidebar.dispose()
  })

  it('closes the card when the row is selected, and again when the sidebar is disposed', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)

    sidebar.el.querySelector('.sidebar-row--worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(sheet()).toBeNull()

    hover(sidebar, '.sidebar-row--worktree')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()
    sidebar.dispose()
    expect(sheet()).toBeNull()
  })

  // The card does not replace the row's `title`: in the collapsed rail the name is not rendered at
  // all, so the tooltip is the only thing identifying the row there, and it is what a screen
  // reader reads.
  it('leaves the worktree row its native tooltip', async () => {
    const sidebar = await open({ branches: () => Promise.resolve({ a1: 'fix/the-dot' }) })
    expect(sidebar.el.querySelector('.sidebar-row--worktree')!.getAttribute('title')).toBe('fix/the-dot')
    sidebar.dispose()
  })
})

/**
 * The rail logo's one hard rule. `readWorkspaceLogos` stats and runs `git` per workspace, and an
 * untimed `stat` on a dead mount never settles — the hang `configStoreGitRepoHang.test.ts` pins.
 * Awaited in `load()`, it left the sidebar with no rows at all, and no rejection for a `catch` to
 * see, so only a never-settling stub can prove the read is off the render path.
 */
describe('the rail logo read', () => {
  it('does not gate the first render when it never settles', async () => {
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a', name: 'steward' })] }),
        logos: () => new Promise<Record<string, string>>(() => {}),
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    expect(sidebar.el.querySelectorAll('.sidebar-row--workspace')).toHaveLength(1)
    sidebar.dispose()
    document.body.replaceChildren()
  })

  // The positive control for the test above: an answer that *does* land repaints the row with it.
  it('repaints the row once the answer lands', async () => {
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a', name: 'steward' })] }),
        logos: () => Promise.resolve({ a: 'https://github.com/acme.png' }),
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    await until(() => sidebar.el.querySelector('.sidebar-logo') !== null)
    expect(sidebar.el.querySelector('.sidebar-logo')?.getAttribute('src')).toContain('acme.png')
    sidebar.dispose()
    document.body.replaceChildren()
  })

  /**
   * One worktree-creation write starts two loads — `onChanged`, and `selectFromMain`'s own `load()` —
   * and the older `logos()` call can resolve last. Without the generation guard it overwrote the
   * newer map, leaving a just-added workspace on its initial until the next config write. The two
   * answers are released in reverse order here, which is the only way to see it.
   */
  it('ignores an answer from a load that a newer one has replaced', async () => {
    const releases: Array<(logos: Record<string, string>) => void> = []
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a', name: 'steward' })] }),
        logos: () => new Promise<Record<string, string>>((resolve) => releases.push(resolve)),
        onChanged: (cb) => {
          changedListener = cb
          return () => {
            changedListener = undefined
          }
        },
      }),
    )
    let changedListener: (() => void) | undefined
    const sidebar = newSidebar()
    await sidebar.ready

    changedListener?.()
    await until(() => releases.length === 2)
    releases[1]!({ a: 'https://github.com/newer.png' })
    await until(() => sidebar.el.querySelector('.sidebar-logo') !== null)

    releases[0]!({ a: 'https://github.com/stale.png' })
    await tick()
    expect(sidebar.el.querySelector('.sidebar-logo')?.getAttribute('src')).toContain('newer.png')
    sidebar.dispose()
    document.body.replaceChildren()
  })

  // A read that rejects is decoration failing, not the config failing: initials stay, no banner.
  it('keeps the initials and raises no banner when the read rejects', async () => {
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a', name: 'steward' })] }),
        logos: () => Promise.reject(new Error('no git')),
      }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    expect(sidebar.el.querySelector('.sidebar-banner')).toBeNull()
    expect(sidebar.el.querySelector('.sidebar-row--workspace')?.getAttribute('data-initial')).toBe('S')
    sidebar.dispose()
    document.body.replaceChildren()
  })
})

function unparkPrompt(sidebar: SidebarView): HTMLElement | null {
  return [...sidebar.el.querySelectorAll<HTMLElement>('.sidebar-alert-backdrop')].find((el) =>
    el.textContent?.includes('Unpark'),
  ) ?? null
}

describe('SidebarView unpark prompt', () => {
  it('holds a worktree error back while it is open, and shows it once it closes', async () => {
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a', parked: true })] }) }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    sidebar.offerUnpark('a')
    expect(unparkPrompt(sidebar)).not.toBeNull()

    pushWorktreeState({ errors: ['boom'] })
    expect(sidebar.el.querySelectorAll('.sidebar-alert-backdrop')).toHaveLength(1)

    const keep = [...unparkPrompt(sidebar)!.querySelectorAll('button')].find((b) => b.textContent === 'Keep Parked')!
    keep.click()
    expect(unparkPrompt(sidebar)).toBeNull()
    expect(sidebar.el.querySelector('.sidebar-alert-backdrop')?.textContent).toContain('Worktree Error')
    sidebar.dispose()
  })

  it('closes when the selected workspace leaves the list', async () => {
    const state = { workspaces: [workspace({ id: 'a', parked: true }), workspace({ id: 'b', name: 'other' })] }
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }) }))
    const sidebar = newSidebar()
    await sidebar.ready
    toggleFilter(sidebar, 'Parked')
    sidebar.el.querySelector('.sidebar-row--workspace')!.dispatchEvent(new Event('click', { bubbles: true }))
    sidebar.offerUnpark('a')
    expect(unparkPrompt(sidebar)).not.toBeNull()

    state.workspaces = [workspace({ id: 'b', name: 'other' })]
    await sidebar.load()
    expect(unparkPrompt(sidebar)).toBeNull()
    expect(isOverlayOpen()).toBe(false)
    sidebar.dispose()
  })
})
