import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ARCHIVED_PAGE_SIZE, ArchivedWorktreesView, retentionCaption } from '../../../src/renderer/archivedList.ts'
import { isOverlayOpen } from '../../../src/renderer/overlay.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { Mutation, MutateOutcome } from '../../../src/shared/workspaceMutate.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { WorktreeFlowsState } from '../../../src/shared/worktreeFlows.ts'
import { toReferenceDate } from '../../../src/shared/configFile.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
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

interface Harness {
  workspaces: Workspace[]
  /** What the next `read` answers. A failure case swaps this rather than the whole bridge. */
  read: () => Promise<Awaited<ReturnType<StewardApi['workspaces']['read']>>>
  mutations: Mutation[]
  remove: Mock<(id: string) => Promise<MutateOutcome>>
  /** `worktrees:delete`'s stub — the archived modal's `Delete…` calls it and nothing else. */
  deleteWorktree: Mock<(id: string) => Promise<string | null>>
  changed: Set<() => void>
  worktreeState: Set<(state: WorktreeFlowsState) => void>
}

let harness: Harness

function stubApi(workspaces: Workspace[]): StewardApi {
  harness = {
    workspaces,
    read: () => Promise.resolve({ ok: true as const, workspaces: harness.workspaces }),
    mutations: [],
    remove: vi.fn(() => Promise.resolve({ outcome: 'refused' } as MutateOutcome)),
    deleteWorktree: vi.fn(() => Promise.resolve(null)),
    changed: new Set(),
    worktreeState: new Set(),
  }
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => harness.read(),
      gitRepos: () => Promise.resolve([]),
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
      mutate: (mutation: Mutation) => {
        harness.mutations.push(mutation)
        return Promise.resolve({ outcome: 'written' as const })
      },
      remove: (id: string) => harness.remove(id),
      onEvicted: () => () => {},
      onSelect: () => () => {},
      onChanged: (cb: () => void) => {
        harness.changed.add(cb)
        return () => harness.changed.delete(cb)
      },
    },
    worktrees: {
      create: () => Promise.resolve(null),
      quickCreate: () => Promise.resolve(null),
      rename: () => Promise.resolve(null),
      usedNames: () => Promise.resolve([]),
      existing: () => Promise.resolve({ type: 'unavailable', message: '' }),
      archive: () => Promise.resolve(null),
      commitArchive: () => Promise.resolve(null),
      delete: (id: string) => harness.deleteWorktree(id),
      advanceDirtyArchive: () => {},
      dismissError: () => {},
      onStateChanged: (cb: (state: WorktreeFlowsState) => void) => {
        harness.worktreeState.add(cb)
        return () => harness.worktreeState.delete(cb)
      },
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

async function openList(workspaces: Workspace[]): Promise<ArchivedWorktreesView> {
  vi.stubGlobal('steward', stubApi(workspaces))
  const view = new ArchivedWorktreesView()
  document.body.append(view.el)
  await view.ready
  return view
}

function rowNames(view: ArchivedWorktreesView): string[] {
  return [...view.el.querySelectorAll('.archived-row__name')].map((el) => el.textContent ?? '')
}

function buttonIn(view: ArchivedWorktreesView, index: number, label: string): HTMLElement {
  const row = view.el.querySelectorAll('.archived-row')[index]!
  const button = [...row.querySelectorAll('button')].find((candidate) => candidate.textContent === label)
  expect(button, `expected a "${label}" button on row ${index}`).toBeDefined()
  return button!
}

function fireConfigChanged(): void {
  for (const listener of [...harness.changed]) listener()
}

/** Pushes a `worktrees:state` payload to every subscribed view, as the main process would. */
function pushWorktreeState(state: Partial<WorktreeFlowsState>): void {
  const full: WorktreeFlowsState = {
    creatingParentIDs: [],
    renamingIDs: [],
    archivingIDs: [],
    removingIDs: [],
    errors: [],
    confirmingDirtyArchive: null,
    ...state,
  }
  for (const listener of [...harness.worktreeState]) listener(full)
}

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('ArchivedWorktreesView', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'live', name: 'live-worktree', parentID: 'a' }),
    workspace({ id: 'old', name: 'archived-first', parentID: 'a', archivedAt: 100 }),
    workspace({ id: 'new', name: 'archived-last', parentID: 'a', archivedAt: 900 }),
  ]

  it('lists only the archived worktrees, most recently archived first', async () => {
    const view = await openList(fixture)

    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])
    expect(view.el.textContent).not.toContain('live-worktree')
    // Each row names its parent workspace.
    expect(view.el.querySelector('.archived-row__parent')?.textContent).toBe('steward')
    view.dispose()
  })

  it('shows the newest ten, and each Load More adds ten until none are left', async () => {
    const archived = Array.from({ length: 25 }, (_, i) =>
      workspace({ id: `w${i}`, name: `wt-${i}`, parentID: 'a', archivedAt: 1000 - i }),
    )
    const view = await openList([workspace({ id: 'a' }), ...archived])
    const more = (): HTMLElement | null => view.el.querySelector('.archived-more')

    expect(ARCHIVED_PAGE_SIZE).toBe(10)
    expect(rowNames(view)).toEqual(archived.slice(0, 10).map((w) => w.name))
    expect(more()?.textContent).toBe('Load More (15 left)')

    more()!.click()
    expect(rowNames(view)).toHaveLength(20)
    expect(more()?.textContent).toBe('Load More (5 left)')
    expect(document.activeElement, 'focus stays on Load More').toBe(more())

    more()!.click()
    expect(rowNames(view)).toHaveLength(25)
    expect(more()).toBeNull()
    expect(document.activeElement, 'then moves to the first new row').toBe(buttonIn(view, 20, 'Unarchive'))

    // A config:changed redraw keeps what was loaded.
    fireConfigChanged()
    await tick()
    expect(rowNames(view)).toHaveLength(25)
    view.dispose()
  })

  it('renders the empty state when nothing is archived', async () => {
    const view = await openList([workspace({ id: 'a' }), workspace({ id: 'live', parentID: 'a' })])

    expect(view.el.querySelectorAll('.archived-row')).toHaveLength(0)
    expect(view.el.querySelector('.archived-empty__title')?.textContent).toBe('No Archived Worktrees')
    expect(view.el.querySelector('.archived-empty__detail')?.textContent).toBe(
      'Archive a worktree from the sidebar to keep it here.',
    )
    view.dispose()
  })

  it('unarchives without confirming, and drops the row on the next config:changed', async () => {
    const view = await openList(fixture)

    buttonIn(view, 0, 'Unarchive').dispatchEvent(new Event('click', { bubbles: true }))

    expect(harness.mutations).toEqual([{ op: 'unarchive', id: 'new' }])
    expect(harness.remove).not.toHaveBeenCalled()
    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])

    // The write's broadcast is what refreshes the list, exactly as it refreshes the sidebar.
    harness.workspaces = harness.workspaces.map((w) => (w.id === 'new' ? { ...w, archivedAt: null } : w))
    fireConfigChanged()
    await tick()

    expect(rowNames(view)).toEqual(['archived-first'])
    view.dispose()
  })

  // `Delete…` replaces `Remove from Steward…` rather than joining it — it goes through
  // `worktrees:delete`, whose flow confirms in main and then takes the worktree off disk. The
  // config-only `{ op: 'remove' }` this row used to send is gone.
  it('deletes through the worktree flows, and no longer offers a config-only remove', async () => {
    const view = await openList(fixture)

    expect([...view.el.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
      'Remove from Steward…',
    )
    buttonIn(view, 0, 'Delete…').dispatchEvent(new Event('click', { bubbles: true }))
    await tick()

    expect(harness.deleteWorktree.mock.calls).toEqual([['new']])
    expect(harness.mutations).toEqual([])
    expect(harness.remove).not.toHaveBeenCalled()
    view.dispose()
  })

  it('shows a refusal from the delete channel without wiping the rows it is still true about', async () => {
    const view = await openList(fixture)
    harness.deleteWorktree.mockResolvedValue("Can't delete the worktree: unknown workspace.")

    buttonIn(view, 0, 'Delete…').dispatchEvent(new Event('click', { bubbles: true }))
    await tick()

    const failure = view.el.querySelector('.archived-failure')
    expect(failure, 'expected the refusal to be shown').not.toBeNull()
    expect(failure!.textContent).toContain("Can't delete the worktree: unknown workspace.")
    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])
    view.dispose()
  })

  // `ArchivedWorktreesView.swift:133-140`: while the delete runs, one spinner stands in for both
  // buttons — `Delete…` would re-confirm and Unarchive would race the removal.
  it('replaces both buttons with a spinner while the row is in removingIDs, and restores them after', async () => {
    const view = await openList(fixture)

    pushWorktreeState({ removingIDs: ['new'] })

    expect(view.el.querySelectorAll('.archived-row')[0]!.querySelector('.archived-row__spinner')).not.toBeNull()
    expect([...view.el.querySelectorAll('.archived-row')[0]!.querySelectorAll('button')]).toHaveLength(0)
    // The other row is untouched: the spinner is keyed by id, not by "a delete is running".
    expect(view.el.querySelectorAll('.archived-row')[1]!.querySelector('.archived-row__spinner')).toBeNull()

    pushWorktreeState({ removingIDs: [] })

    expect(view.el.querySelectorAll('.archived-row')[0]!.querySelector('.archived-row__spinner')).toBeNull()
    expect(buttonIn(view, 0, 'Delete…')).toBeDefined()
    view.dispose()
  })

  // `archivedAt` is reference-date **seconds**. The caption is two
  // differences on that one clock — age, and time left before the purge takes it.
  it('captions each row with its archived age and its deletion deadline', async () => {
    const now = toReferenceDate(Date.now())
    const twoDays = 2 * 24 * 60 * 60
    const view = await openList([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'old', name: 'archived', parentID: 'a', archivedAt: now - twoDays }),
    ])

    expect(view.el.querySelector('.archived-row__retention')?.textContent).toBe(
      'Archived 2 days ago · deletes in 5 days',
    )
    view.dispose()
  })

  // Through the row rather than the formatter: the caption reads the same predicate
  // the purge does, so an archived root — which the purge now skips — is not shown a deadline.
  it('shows an archived root its age and no deadline', async () => {
    const now = toReferenceDate(Date.now())
    const view = await openList([workspace({ id: 'root', name: 'orphaned', archivedAt: now - 2 * 24 * 60 * 60 })])

    expect(view.el.querySelector('.archived-row__retention')?.textContent).toBe('Archived 2 days ago')
    view.dispose()
  })

  it('shows a worktree whose parent is gone, with no parent name', async () => {
    const view = await openList([workspace({ id: 'orphan', name: 'orphan', parentID: 'gone', archivedAt: 5 })])

    expect(rowNames(view)).toEqual(['orphan'])
    expect(view.el.querySelector('.archived-row__parent')).toBeNull()
    view.dispose()
  })

  it('hands every list it renders to its owner, so Home counts from the same read', async () => {
    vi.stubGlobal('steward', stubApi(fixture))
    const onRead = vi.fn()
    const view = new ArchivedWorktreesView(onRead)
    await view.ready

    expect(onRead.mock.calls).toEqual([[fixture]])
    view.dispose()
  })

  // A section of Home, not a modal: registering would suppress every workspace shortcut for as long as Home exists.
  it('does not register as an overlay', async () => {
    const view = await openList(fixture)

    expect(isOverlayOpen()).toBe(false)
    view.dispose()
  })

  it('stops listening for config:changed once disposed', async () => {
    const view = await openList(fixture)
    view.dispose()

    expect(harness.changed.size).toBe(0)
  })
})

// The sidebar's banner says nothing about this section, so it has to answer for its own reads.
describe('ArchivedWorktreesView and a failed read', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'old', name: 'archived-first', parentID: 'a', archivedAt: 100 }),
    workspace({ id: 'new', name: 'archived-last', parentID: 'a', archivedAt: 900 }),
  ]

  it('keeps the rows it is showing, rather than emptying to the empty state', async () => {
    const view = await openList(fixture)
    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])

    harness.read = () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' })
    await view.load()

    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])
    expect(view.el.querySelector('.archived-empty')).toBeNull()
    expect(view.el.querySelector('.archived-failure')).toBeNull()
    view.dispose()
  })

  it('says so in the body when the first read fails, instead of showing a blank panel', async () => {
    vi.stubGlobal('steward', stubApi(fixture))
    harness.read = () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' })
    const view = new ArchivedWorktreesView()
    document.body.append(view.el)
    await view.ready

    expect(view.el.querySelector('.archived-failure')?.textContent).toContain(
      'Could not read workspaces.json: boom',
    )
    expect(view.el.querySelector('.archived-empty')).toBeNull()
    expect(view.el.querySelectorAll('.archived-row')).toHaveLength(0)
    view.dispose()
  })

  it('replaces the failure line with the rows once a read works', async () => {
    vi.stubGlobal('steward', stubApi(fixture))
    harness.read = () => Promise.resolve({ ok: false as const, error: 'boom' })
    const view = new ArchivedWorktreesView()
    document.body.append(view.el)
    await view.ready
    expect(view.el.querySelector('.archived-failure')).not.toBeNull()

    harness.read = () => Promise.resolve({ ok: true as const, workspaces: harness.workspaces })
    await view.load()

    expect(view.el.querySelector('.archived-failure')).toBeNull()
    expect(rowNames(view)).toEqual(['archived-last', 'archived-first'])
    view.dispose()
  })
})

// The same hazard `SidebarView` has a counter for: the modal listens to the same
// broadcast, so two events in a row start two reads and the first can resolve last.
describe('ArchivedWorktreesView overlapping loads', () => {
  type Read = Awaited<ReturnType<StewardApi['workspaces']['read']>>

  it('renders the newer snapshot when the older read resolves last', async () => {
    vi.stubGlobal('steward', stubApi([]))
    const resolvers: Array<(value: Read) => void> = []
    harness.read = () => new Promise<Read>((resolve) => resolvers.push(resolve))
    const view = new ArchivedWorktreesView()
    document.body.append(view.el)
    const second = view.load()

    resolvers[1]!({ ok: true, workspaces: [workspace({ id: 'new', name: 'newer', archivedAt: 5 })] })
    await second
    resolvers[0]!({ ok: true, workspaces: [workspace({ id: 'old', name: 'older', archivedAt: 5 })] })
    await view.ready

    expect(rowNames(view)).toEqual(['newer'])
    view.dispose()
  })
})

// `Intl.RelativeTimeFormat`, not a date library — the shipped-dependency budget is five and
// full. Every value is in reference-date seconds, and both halves are differences on that one
// clock, so the caption never converts to a `Date` at all.
describe('retentionCaption', () => {
  const day = 24 * 60 * 60
  // An arbitrary fixed instant on the reference-date clock — no `Date.now()`, so the wording below
  // is the same on every run.
  const now = 800_000_000

  it('reads the archived age and the deletion deadline, in the largest unit that fits', () => {
    expect(retentionCaption(now - 2 * day, now, true)).toBe('Archived 2 days ago · deletes in 5 days')
    expect(retentionCaption(now - 6 * day, now, true)).toBe('Archived 6 days ago · deletes in 1 day')
    expect(retentionCaption(now - 2 * 60 * 60, now, true)).toBe('Archived 2 hours ago · deletes in 7 days')
    expect(retentionCaption(now, now, true)).toBe('Archived 0 seconds ago · deletes in 1 week')
  })

  // A caption read a fraction of a second after the stamp must not lose a whole day off both
  // halves, which is what truncating toward zero does.
  it('rounds rather than truncating toward zero', () => {
    expect(retentionCaption(now - 2 * day + 0.4, now, true)).toBe('Archived 2 days ago · deletes in 5 days')
  })

  it('says the deletion is pending once the deadline has passed', () => {
    expect(retentionCaption(now - 8 * day, now, true)).toBe('Archived 1 week ago · deletion pending')
    expect(retentionCaption(now - 7 * day, now, true)).toBe('Archived 1 week ago · deletion pending')
  })

  // A caption must not promise a deletion that will not happen. A row the purge will never
  // take — an archived root, reachable only by hand-editing the config — shows its age and no
  // deadline.
  it('drops the deadline for a row the purge will not take', () => {
    expect(retentionCaption(now - 2 * day, now, false)).toBe('Archived 2 days ago')
  })
})
