import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { isOverlayOpen } from '../../../src/renderer/overlay.ts'
import { ROW_DRAG_TYPE, SidebarView } from '../../../src/renderer/sidebar.ts'
import type { MenuChannel } from '../../../src/shared/menu.ts'
import type { TerminalState } from '../../../src/shared/session.ts'
import type { AutoPullStatusMap } from '../../../src/shared/autoPull.ts'
import type { BranchMap } from '../../../src/shared/worktreeBranches.ts'
import { HOVER_SHEET_DELAY_MS, HOVER_SHEET_GRACE_MS } from '../../../src/renderer/worktreeHoverSheet.ts'
import { countChecks, loginHostKey, type CIPollMap, type ViewerLoginMap, type WorktreeCIPoll } from '../../../src/shared/worktreeCIStatus.ts'
import type { PullRequestMap, WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'
import type { ExistingWorktreesResult } from '../../../src/shared/gitWorktree.ts'
import type { NewWorktreeSource, WorktreeFlowsState } from '../../../src/shared/worktreeFlows.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { descriptionOf, getAllByRole, getByLabel, getByRole, getByText, queryAllByLabel, queryAllByRole, queryByRole, queryByText } from '../helpers/query.ts'
import { CONFIG_ERROR_HINT } from '../../../src/shared/configFile.ts'
import { until } from '../helpers/wait.ts'
import { NAMES } from '../../../src/shared/worktreeName.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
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
    errorForceDeleteID: null,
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

/** Every row, in order: group headers, workspaces and worktrees. */
function rowElements(sidebar: SidebarView): HTMLElement[] {
  return [...sidebar.el.querySelectorAll<HTMLElement>('[data-kind]')]
}

function rowsOf(sidebar: SidebarView, kind: 'group' | 'onHold' | 'workspace' | 'worktree'): HTMLElement[] {
  return [...sidebar.el.querySelectorAll<HTMLElement>(`[data-kind="${kind}"]`)]
}

/** The row whose name is `name`. */
function row(sidebar: SidebarView, name: string): HTMLElement {
  const el = getByText(sidebar.el, name).closest<HTMLElement>('[data-kind]')
  if (el === null) throw new Error(`No row named ${name}`)
  return el
}

/** The row's name: the last element that carries a name style, since a worktree's PR number comes first. */
function rowName(el: Element | null): string {
  return [...(el?.closest('[data-kind]')?.querySelectorAll('[data-state]') ?? [])].at(-1)?.textContent ?? ''
}

/** Row identity and order, as the reconcile leaves it. */
function rowLabels(sidebar: SidebarView): string[] {
  return rowElements(sidebar).map(rowName)
}

function nameState(sidebar: SidebarView, name: string): string | undefined {
  return getByText(sidebar.el, name).dataset.state
}

const selectedRows = (sidebar: SidebarView): HTMLElement[] =>
  [...sidebar.el.querySelectorAll<HTMLElement>('[aria-current="true"]')]

const addWorktreeButtons = (root: ParentNode): HTMLElement[] => queryAllByRole(root, 'button', { name: 'Add worktree' })

const addWorktreeButton = (root: ParentNode): HTMLElement => getByRole(root, 'button', { name: 'Add worktree' })

const foldButton = (sidebar: SidebarView): HTMLElement | null =>
  queryByRole(sidebar.el, 'button', { name: /^(Show|Hide) \d+ worktrees?$/ })

const banner = (sidebar: SidebarView): HTMLElement | null => queryByRole(sidebar.el, 'alert')

const filterButton = (sidebar: SidebarView): HTMLElement =>
  getByRole(sidebar.el, 'button', { name: 'Filter workspaces by state' })

function pickMenuItem(label: string): void {
  getByRole(document, 'menuitem', { name: label }).dispatchEvent(
    new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 30 }),
  )
}

const FILTER_EMPTY = 'No workspace is in a state the filter shows.'

/** Opens the New Worktree sheet from the row's "+" and submits a blank worktree named `name`. */
function createBlankWorktree(root: ParentNode, name: string): void {
  addWorktreeButton(root).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  // The sheet opens on Prompt (f-122), so Blank has to be picked explicitly.
  getByRole(document, 'tab', { name: 'Blank' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  const nameInput = getByLabel(getByRole(document, 'tabpanel', { name: 'Blank' }), 'Name') as HTMLInputElement
  nameInput.value = name
  nameInput.dispatchEvent(new Event('input', { bubbles: true }))
  getByRole(document, 'button', { name: 'Create' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'steward', path: '~/code/steward', ...overrides })
}

function stubApi(overrides: {
  read?: () => Promise<Awaited<ReturnType<StewardApi['workspaces']['read']>>>
  gitRepos?: () => Promise<string[]>
  logos?: () => Promise<Record<string, string>>
  branches?: () => Promise<BranchMap>
  collapsedGroups?: () => Promise<string[]>
  setCollapsedGroups?: (groups: string[]) => Promise<void>
  foldedWorktrees?: () => Promise<string[]>
  setFoldedWorktrees?: (ids: string[]) => Promise<void>
  openOnHold?: () => Promise<string[]>
  setOpenOnHold?: (ids: string[]) => Promise<void>
  onChanged?: (cb: () => void) => () => void
  onSelect?: (cb: (id: string) => void) => () => void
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
    forceDelete?: (id: string) => Promise<string | null>
    advanceDirtyArchive?: () => void
    dismissError?: () => void
  }
}): StewardApi {
  const { worktrees, terminalState, collapsedGroups, setCollapsedGroups, foldedWorktrees, setFoldedWorktrees, openOnHold, setOpenOnHold, ...workspaces } = overrides
  return stubStewardApi({
    workspaces: {
      ...workspaces,
      onPullRequestsChanged: (cb: (map: PullRequestMap) => void) => subscribe(pullRequestHandlers, cb),
      onCIPollsChanged: (cb: (map: CIPollMap) => void) => subscribe(ciPollHandlers, cb),
      onViewerLoginsChanged: (cb: (map: ViewerLoginMap) => void) => subscribe(viewerLoginHandlers, cb),
      activated: (id: string) => activatedIDs.push(id),
      onAutoPullChanged: (cb: (statuses: AutoPullStatusMap) => void) => {
        autoPullHandlers.add(cb)
        return () => autoPullHandlers.delete(cb)
      },
    },
    worktrees: {
      ...worktrees,
      onStateChanged: (cb: (state: WorktreeFlowsState) => void) => {
        worktreeStateHandlers.add(cb)
        return () => worktreeStateHandlers.delete(cb)
      },
    },
    uiState: { collapsedGroups, setCollapsedGroups, foldedWorktrees, setFoldedWorktrees, openOnHold, setOpenOnHold },
    menu: {
      on: (channel, cb) => {
        const handlers = menuHandlers.get(channel) ?? new Set()
        menuHandlers.set(channel, handlers)
        handlers.add(cb)
        return () => handlers.delete(cb)
      },
    },
    terminals: {
      state: terminalState,
      onState: (cb) => {
        stateHandlers.add(cb)
        return () => stateHandlers.delete(cb)
      },
    },
  })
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

    expect(rowElements(sidebar).map((row) => row.dataset.kind)).toEqual(['group', 'workspace', 'worktree', 'workspace'])
    expect(rowLabels(sidebar)).toEqual(['Work (1)', 'steward', 'fix-thing', 'other'])
    expect(queryByRole(sidebar.el, 'img', { name: 'Git repository' })).not.toBeNull()
  })

  // Review Important 2: the git-badge stat and the logo read are untimed and can hang forever on
  // a dead mount or a VM that isn't up (the hang `configStoreGitRepoHang.test.ts` pins). Awaited in
  // `load()`, either left the sidebar with no rows and no rejection to catch, so only a
  // never-settling stub proves both are off the render path.
  it('renders rows without waiting on the git-repo badge or logo reads, which can hang', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        gitRepos: () => new Promise(() => {}),
        logos: () => new Promise(() => {}),
      }),
    )

    const sidebar = newSidebar(() => {})
    await sidebar.ready

    expect(rowsOf(sidebar, 'workspace')).toHaveLength(1)
    expect(queryByRole(sidebar.el, 'img', { name: 'Git repository' })).toBeNull()
    sidebar.dispose()
  })

  it('selects a workspace on click and reports it', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))

    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready

    row(sidebar, 'steward').dispatchEvent(new Event('click', { bubbles: true }))

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
    expect(row(sidebar, 'steward').getAttribute('aria-current') === 'true').toBe(true)
  })

  it('showHome clears the selection and reports null once, and does nothing with nothing selected', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))

    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready
    sidebar.showHome()
    expect(onSelect).not.toHaveBeenCalled()

    row(sidebar, 'steward').dispatchEvent(new Event('click', { bubbles: true }))
    onSelect.mockClear()
    sidebar.showHome()

    expect(onSelect.mock.calls).toEqual([[null]])
    expect(selectedRows(sidebar)[0] ?? null).toBeNull()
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
    expect(rowsOf(sidebar, 'worktree')).toHaveLength(2)

    getByRole(sidebar.el, 'button', { name: 'Hide 2 worktrees' }).dispatchEvent(new Event('click', { bubbles: true }))

    expect(setFoldedWorktrees).toHaveBeenCalledWith(['a'])
    expect(rowsOf(sidebar, 'worktree')).toHaveLength(0)
    getByRole(sidebar.el, 'button', { name: 'Show 2 worktrees' })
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
    expect(foldButton(sidebar)).not.toBeNull()

    state.workspaces = [parent]
    changedListener?.()
    await tick()

    expect(foldButton(sidebar)).toBeNull()

    // The control: a worktree back means a chevron back, so the assertion above is not just
    // reading a sidebar that lost the ability to render one.
    state.workspaces = [parent, workspace({ id: 'a2', name: 'feat', parentID: 'a' })]
    changedListener?.()
    await tick()

    expect(foldButton(sidebar)).not.toBeNull()
    sidebar.dispose()
  })

  // The fold's own row key, not the worktree's: a bell on a folded-away worktree changes nothing
  // else in the parent row — `nameStyle` reads only that row's own id — so a key that misses
  // `hiddenAttention` reuses the row and the mark never lands.
  it('starts folded from the stored set, and marks the fold while a hidden worktree rings the bell', async () => {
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
    expect(rowsOf(sidebar, 'worktree')).toHaveLength(0)
    expect(foldButton(sidebar)!.classList.contains('sidebar-fold--attention')).toBe(false)

    pushState({ running: [], attention: ['a1'], working: [], done: [], messages: {} })
    expect(foldButton(sidebar)!.classList.contains('sidebar-fold--attention')).toBe(true)

    // The control: the mark goes when the bell does, rather than sticking on the reused row.
    pushState({ running: [], attention: [], working: [], done: [], messages: {} })
    expect(foldButton(sidebar)!.classList.contains('sidebar-fold--attention')).toBe(false)
    sidebar.dispose()
  })

  it('opens and closes the On Hold group, saves it, and marks it while a member rings the bell', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', parentID: 'a', onHold: true }),
    ]
    const saved: string[][] = []
    vi.stubGlobal('steward', stubApi({
      read: () => Promise.resolve({ ok: true, workspaces: fixture }),
      openOnHold: () => Promise.resolve(['a']),
      setOpenOnHold: (ids) => {
        saved.push(ids)
        return Promise.resolve()
      },
    }))
    const sidebar = newSidebar(() => {})
    await sidebar.ready
    const header = () => rowsOf(sidebar, 'onHold')[0]!
    expect(header().getAttribute('aria-expanded')).toBe('true')
    expect(rowsOf(sidebar, 'worktree')).toHaveLength(1)

    header().click()
    expect(header().getAttribute('aria-expanded')).toBe('false')
    expect(rowsOf(sidebar, 'worktree')).toHaveLength(0)
    expect(header().querySelector('[data-state]')?.getAttribute('data-state')).toBe('idle')

    pushState({ running: [], attention: ['a1'], working: [], done: [], messages: {} })
    expect(header().querySelector('[data-state]')?.getAttribute('data-state')).toBe('attention')

    header().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(rowsOf(sidebar, 'worktree')).toHaveLength(1)
    expect(saved).toEqual([[], ['a']])

    fixture.push(workspace({ id: 'a2', name: 'nav', parentID: 'a', onHold: true }))
    await sidebar.load()
    expect(header().textContent).toBe('On Hold (2)')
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
    const top = rowsOf(sidebar, 'workspace')[0]!
    const worktree = rowsOf(sidebar, 'worktree')[0]!
    expect(top.hasAttribute('data-working')).toBe(false)

    pushState({ running: ['a', 'a1'], attention: [], working: ['a', 'a1'], done: [], messages: {} })
    expect(rowsOf(sidebar, 'workspace')[0]).toBe(top)
    expect(rowsOf(sidebar, 'worktree')[0]).toBe(worktree)
    expect(top.hasAttribute('data-working')).toBe(true)
    expect(worktree.hasAttribute('data-working')).toBe(true)
    expect(queryByRole(worktree, 'progressbar')).toBeNull()

    pushState({ running: ['a', 'a1'], attention: ['a'], working: ['a1'], done: [], messages: {} })
    const rebuilt = rowsOf(sidebar, 'workspace')[0]!
    expect(rebuilt).not.toBe(top)
    expect(rebuilt.hasAttribute('data-working')).toBe(false)

    pushState({ running: ['a', 'a1'], attention: [], working: ['a'], done: [], messages: {} })
    expect(rowsOf(sidebar, 'workspace')[0]!.hasAttribute('data-working')).toBe(true)
    sidebar.dispose()
  })

  it('folds a group on header click and saves the collapsed set', async () => {
    const fixture = [
      workspace({ id: 'a', name: 'steward', group: 'Work' }),
      workspace({ id: 'b', name: 'other', group: 'Work' }),
    ]
    const setCollapsedGroups = vi.fn(() => Promise.resolve())
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), setCollapsedGroups }))

    const sidebar = newSidebar(() => {})
    await sidebar.ready

    const header = row(sidebar, 'Work (2)')
    expect(header.getAttribute('aria-expanded')).toBe('true')

    header.dispatchEvent(new Event('click', { bubbles: true }))

    expect(setCollapsedGroups).toHaveBeenCalledWith(['Work'])
    expect(row(sidebar, 'Work (2)').getAttribute('aria-expanded')).toBe('false')
    expect(rowsOf(sidebar, 'workspace')).toHaveLength(0)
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
    expect(banner(sidebar)).toBeNull()

    await sidebar.load()

    expect(banner(sidebar)?.textContent).toContain('boom')
    expect(queryByText(banner(sidebar)!, CONFIG_ERROR_HINT)?.textContent).toContain(
      '~/.config/steward/workspaces.json',
    )
    // The collapsed rail hides both text spans, so the title is the only way the message survives
    // there — and the rail is a setting that persists across launches.
    const title = banner(sidebar)?.getAttribute('title')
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

    expect(banner(sidebar)?.textContent).toContain('workspaces:read is not registered')
    expect(queryByText(banner(sidebar)!, CONFIG_ERROR_HINT)).toBeNull()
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
    const rowBefore = row(sidebar, 'steward')
    expect(sidebar.el.textContent).not.toContain('other')

    state.workspaces = [...state.workspaces, workspace({ id: 'b', name: 'other' })]
    changedListener?.()
    await tick()

    expect(sidebar.el.textContent).toContain('other')
    expect(rowsOf(sidebar, 'workspace')).toHaveLength(2)
    expect(row(sidebar, 'steward')).toBe(rowBefore)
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
    expect(rowsOf(sidebar, 'group')[0]?.textContent).toContain('Work (1)')

    state.workspaces = [state.workspaces[0]!, workspace({ id: 'b', name: 'b', path: '~/b', group: 'Work' })]
    changedListener?.()
    await tick()

    expect(rowsOf(sidebar, 'group')[0]?.textContent).toContain('Work (2)')
    sidebar.dispose()
  })

  // dispose() while the constructor's own load() is still in flight must stop that load from
  // rendering rows, or a banner, into the now-detached element.
  it.each<[string, Awaited<ReturnType<StewardApi['workspaces']['read']>> | Error]>([
    ['resolves', { ok: true, workspaces: [workspace({ id: 'a' })] }],
    ['rejects', new Error('boom')],
  ])('renders nothing into a detached element when the initial load %s after dispose', async (_name, outcome) => {
    let settle: () => void = () => {}
    const pending = new Promise<Awaited<ReturnType<StewardApi['workspaces']['read']>>>((resolve, reject) => {
      settle = () => (outcome instanceof Error ? reject(outcome) : resolve(outcome))
    })
    vi.stubGlobal('steward', stubApi({ read: () => pending }))

    const sidebar = newSidebar(() => {})
    sidebar.dispose()
    settle()
    await sidebar.ready

    expect(rowElements(sidebar)).toHaveLength(0)
    expect(banner(sidebar)).toBeNull()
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

    it('enters the list at the first row and scrolls it into view, and stops listening once disposed', async () => {
      const scrollSpy = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {})
      const onSelect = vi.fn()
      const sidebar = await sidebarWithGroup(onSelect)

      fireMenu('menu:selectNext')

      expect(onSelect.mock.calls).toEqual([[expect.objectContaining({ id: 'a' })]])
      expect(scrollSpy.mock.contexts).toEqual([row(sidebar, 'alpha')])
      sidebar.dispose()
      fireMenu('menu:selectNext')
      expect(onSelect).toHaveBeenCalledOnce()
      scrollSpy.mockRestore()
    })

    it('steps over the group header, and wraps at the start', async () => {
      const onSelect = vi.fn()
      const sidebar = await sidebarWithGroup(onSelect)
      row(sidebar, 'alpha').dispatchEvent(new Event('click', { bubbles: true }))

      fireMenu('menu:selectNext')
      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'b' }))
      fireMenu('menu:selectPrevious')
      fireMenu('menu:selectPrevious')
      expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c' }))
      sidebar.dispose()
    })

    it('changes nothing for the only row, already selected', async () => {
      vi.stubGlobal(
        'steward',
        stubApi({ read: () => Promise.resolve({ ok: true, workspaces: [workspace({ id: 'a' })] }) }),
      )
      const onSelect = vi.fn()
      const sidebar = newSidebar(onSelect)
      await sidebar.ready

      row(sidebar, 'steward').dispatchEvent(new Event('click', { bubbles: true }))
      onSelect.mockClear()

      fireMenu('menu:selectNext')

      expect(onSelect).not.toHaveBeenCalled()
      sidebar.dispose()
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

      expect(nameState(sidebar, 'alpha')).toBe('running')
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
      expect(nameState(sidebar, 'alpha')).toBe('running')

      answer({ running: [], attention: [], working: [], done: [], messages: {} })
      await Promise.resolve()
      await Promise.resolve()

      expect(nameState(sidebar, 'alpha')).toBe('running')
      sidebar.dispose()
    })

    it('moves a row from idle to running to attention', async () => {
      const sidebar = await loaded()
      expect(nameState(sidebar, 'alpha')).toBe('idle')

      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
      expect(nameState(sidebar, 'alpha')).toBe('running')

      // Attention wins over running, and the workspace is both at the end of a turn.
      pushState({ running: ['a'], attention: ['a'], working: [], done: [], messages: {} })
      expect(nameState(sidebar, 'alpha')).toBe('attention')

      pushState({ running: [], attention: [], working: [], done: [], messages: {} })
      expect(nameState(sidebar, 'alpha')).toBe('idle')
      sidebar.dispose()
    })

    it('lights the group header when a member needs attention', async () => {
      const sidebar = await loaded()
      expect(nameState(sidebar, 'Work (1)')).toBe('idle')

      pushState({ running: [], attention: ['a'], working: [], done: [], messages: {} })

      expect(nameState(sidebar, 'Work (1)')).toBe('attention')
      sidebar.dispose()
    })

    it('reuses every row for a push that changes nothing, and only the changed row for one that does, in order', async () => {
      const sidebar = await loaded()
      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
      const before = rowElements(sidebar)

      pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
      expect(rowElements(sidebar)).toEqual(before)
      for (const [index, el] of rowElements(sidebar).entries()) expect(el).toBe(before[index])

      pushState({ running: ['a', 'a1'], attention: [], working: [], done: [], messages: {} })
      const after = rowElements(sidebar)
      expect(rowLabels(sidebar)).toEqual(['Work (1)', 'alpha', 'fix', 'beta'])
      expect(nameState(sidebar, 'fix')).toBe('running')
      expect(after[2]).not.toBe(before[2])
      for (const index of [0, 1, 3]) expect(after[index]).toBe(before[index])
      sidebar.dispose()
    })
  })
})

// Removing or archiving the selected
// workspace left the workspace column rendering a row that is no longer in the sidebar.
describe('selection reconcile after a reload', () => {
  // An archived worktree is still in the list — it just has no row — so membership alone is not
  // the test.
  it.each([
    ['leaves the list', (list: Workspace[]) => list.filter((entry) => entry.id !== 'a1')],
    ['is archived', (list: Workspace[]) => list.map((entry) => (entry.id === 'a1' ? { ...entry, archivedAt: 1 } : entry))],
  ])('clears the selection, and says so, when the selected worktree %s', async (_name, change) => {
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

    row(sidebar, 'fix').dispatchEvent(new Event('click', { bubbles: true }))
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a1' }))

    state.workspaces = change(state.workspaces)
    await sidebar.load()

    expect(onSelect).toHaveBeenLastCalledWith(null)
    expect(selectedRows(sidebar)).toEqual([])
    sidebar.dispose()
  })

  // `load()` used to leave a surviving selection's stale object
  // in place, which is exactly what left `main.ts`'s `selectedWorkspace` (and so the command bar,
  // the ⌘K palette, and the shortcut dispatcher) reading pre-edit data — an edited command's *old*
  // text would run. Re-notifying with the fresh object is the fix.
  it('re-notifies with the fresh workspace when the selection survives the reload, and not with nothing selected', async () => {
    const state = { workspaces: [workspace({ id: 'a', name: 'steward' }), workspace({ id: 'b', name: 'other' })] }
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }) }))
    const onSelect = vi.fn()
    const sidebar = newSidebar(onSelect)
    await sidebar.ready
    await sidebar.load()
    expect(onSelect).not.toHaveBeenCalled()

    row(sidebar, 'steward').dispatchEvent(new Event('click', { bubbles: true }))
    onSelect.mockClear()

    state.workspaces = [workspace({ id: 'a', name: 'renamed' }), workspace({ id: 'b', name: 'other' })]
    await sidebar.load()

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a', name: 'renamed' }))
    expect(selectedRows(sidebar)[0] ?? null).not.toBeNull()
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

  it.each(['last', 'first'])('renders the newer snapshot when the older load resolves %s', async (order) => {
    const { resolvers, api } = pendingReads()
    vi.stubGlobal('steward', api)
    const sidebar = newSidebar()
    const second = sidebar.load()
    const older = async () => {
      resolvers[0]!({ ok: true, workspaces: [workspace({ id: 'a', name: 'older' })] })
      await sidebar.ready
    }
    const newer = async () => {
      resolvers[1]!({ ok: true, workspaces: [workspace({ id: 'b', name: 'newer' })] })
      await second
    }

    for (const step of order === 'last' ? [newer, older] : [older, newer]) await step()

    expect(rowLabels(sidebar)).toEqual(['newer'])
    sidebar.dispose()
  })
})

const ROW_HEIGHT = 20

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
  const transfer = { dropEffect: 'uninitialized', types: [ROW_DRAG_TYPE] }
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
  // Every state by default: most specs here are not about the filter.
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
  filterButton(sidebar).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  getByRole(document, 'menuitem', { name: label }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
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
    const button = filterButton(sidebar)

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
    const empty = queryByText(sidebar.el, FILTER_EMPTY)?.parentElement ?? null
    expect(empty).not.toBeNull()

    // The panel's own button is the way back, and it shows every state.
    const showAll = getByRole(empty!, 'button', { name: 'Show All Workspaces' })
    showAll.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rowLabels(sidebar)).toEqual(['a', 'b', 'p'])
    expect(queryByText(sidebar.el, FILTER_EMPTY)).toBeNull()
    expect(filterButton(sidebar).getAttribute('aria-pressed')).toBe('false')
    sidebar.dispose()
  })

  it('leaves the panel out while some row survives the filter', async () => {
    const sidebar = await sidebarWith(three(), [], () => {}, ['active'])
    pushState({ running: ['a'], attention: [], working: [], done: [], messages: {} })
    expect(rowLabels(sidebar)).toEqual(['a'])
    expect(queryByText(sidebar.el, FILTER_EMPTY)).toBeNull()

    // The last running workspace exits: the panel appears without the filter being touched.
    pushState({ running: [], attention: [], working: [], done: [], messages: {} })
    expect(queryByText(sidebar.el, FILTER_EMPTY)).not.toBeNull()
    sidebar.dispose()
  })
})

describe('SidebarView reordering', () => {
  const three = [
    workspace({ id: 'a', name: 'a', path: '~/a' }),
    workspace({ id: 'b', name: 'b', path: '~/b' }),
    workspace({ id: 'c', name: 'c', path: '~/c' }),
  ]

  it('makes group, workspace and worktree rows draggable', async () => {
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'a', name: 'a', group: 'Work' }),
        workspace({ id: 'a1', name: 'a1', path: '~/a/1', parentID: 'a' }),
      ],
      [],
    )

    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual(['true', 'true', 'true'])
    sidebar.dispose()
  })

  it('reorders a worktree among its siblings, and refuses to drop it under another workspace', async () => {
    const mutations: Mutation[] = []
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'a', name: 'a' }),
        workspace({ id: 'a1', name: 'a1', path: '~/a/1', parentID: 'a' }),
        workspace({ id: 'a2', name: 'a2', path: '~/a/2', parentID: 'a' }),
        workspace({ id: 'b', name: 'b', path: '~/b' }),
      ],
      mutations,
    )

    dragRow(sidebar, 2, 3, 'bottom')
    expect(mutations).toEqual([])
    dragRow(sidebar, 2, 1, 'top')
    dragRow(sidebar, 1, 2, 'bottom')
    expect(mutations).toEqual([
      { op: 'moveWorktree', id: 'a2', beforeID: 'a1' },
      { op: 'moveWorktree', id: 'a1', beforeID: null },
    ])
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
    expect(rows[2]!.getAttribute('data-drop')).toBeNull()
    expect(rows[3]!.getAttribute('data-drop')).toBe('above')

    // Over its own last row, where the drop is refused: no line, and a cursor that says so.
    expect(dragOverWithTransfer(rows[5]!, 5 * ROW_HEIGHT + 4).dropEffect).toBe('none')
    expect(sidebar.el.querySelectorAll('[data-drop]')).toHaveLength(0)

    rows[1]!.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientY: 2 * ROW_HEIGHT - 4 }))
    expect(mutations).toEqual([{ op: 'moveRoots', ids: ['e'], beforeID: 'c', group: 'Other' }])
    sidebar.dispose()
  })

  it('reorders while the filter hides a row', async () => {
    const mutations: Mutation[] = []
    const sidebar = await sidebarWith(
      [
        workspace({ id: 'h', name: 'h', path: '~/h', group: 'Work', parked: true }),
        workspace({ id: 'a', name: 'a', group: 'Work' }),
        workspace({ id: 'b', name: 'b', path: '~/b' }),
        workspace({ id: 'b1', name: 'b1', path: '~/b/1', parentID: 'b' }),
        workspace({ id: 'b2', name: 'b2', path: '~/b/2', parentID: 'b' }),
        workspace({ id: 'b3', name: 'b3', path: '~/b/3', parentID: 'b', parked: true }),
      ],
      mutations,
      () => {},
      null,
    )
    // Rows: [Work header, a, b, b1, b2].
    stubRects(sidebar)
    expect(rowLabels(sidebar)).toHaveLength(5)

    dragRow(sidebar, 2, 0, 'top')
    dragRow(sidebar, 0, 4, 'bottom')
    dragRow(sidebar, 3, 4, 'bottom')
    expect(mutations).toEqual([
      { op: 'moveRoots', ids: ['b'], beforeID: 'h', group: null },
      { op: 'moveRoots', ids: ['h', 'a'], beforeID: null, group: 'Work' },
      { op: 'moveWorktree', id: 'b1', beforeID: null },
    ])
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
    expect(banner(sidebar)).not.toBeNull()
    expect(rowElements(sidebar).map((row) => row.getAttribute('draggable'))).toEqual([null, null, null])

    dragRow(sidebar, 2, 0, 'top')
    expect(mutations).toEqual([])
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

  // `to === items.length` has no row to draw above, so it marks the last row's bottom edge instead.
  it('draws one insertion line while the drop is resolvable, under the last row for an append, and none while it is not', async () => {
    const sidebar = await sidebarWith(three, [])
    const rows = rowElements(sidebar)

    rows[0]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
    rows[2]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 2 * ROW_HEIGHT + 4 }))
    expect(sidebar.el.querySelectorAll('[data-drop]')).toHaveLength(1)
    expect(rows[2]!.getAttribute('data-drop')).toBe('above')

    rows[2]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 3 * ROW_HEIGHT - 4 }))
    expect(sidebar.el.querySelectorAll('[data-drop]')).toHaveLength(1)
    expect(rows[2]!.getAttribute('data-drop')).toBe('below')

    // Back over its own gap, which resolves to nothing.
    rows[0]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 4 }))
    expect(sidebar.el.querySelectorAll('[data-drop]')).toHaveLength(0)
    sidebar.dispose()
  })

  it('keeps the line while the pointer crosses from row to row, and takes it away when the drag leaves or is cancelled', async () => {
    const sidebar = await sidebarWith(three, [])
    const rows = rowElements(sidebar)
    const leave = (relatedTarget: Element | null): unknown =>
      rows[2]!.dispatchEvent(new MouseEvent('dragleave', { bubbles: true, relatedTarget }))
    const lines = (): number => sidebar.el.querySelectorAll('[data-drop]').length

    rows[0]!.dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))
    rows[2]!.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY: 2 * ROW_HEIGHT + 4 }))
    leave(rows[1]!)
    expect(lines()).toBe(1)
    leave(null)
    expect(lines()).toBe(0)
    sidebar.dispose()
  })

  // `config:changed` can land mid-gesture and rebuild `items`. A stored index would then name
  // whichever workspace had moved into that slot.
  describe('a list rebuilt mid-gesture', () => {
    async function dragThenReload(next: Workspace[], mutations: Mutation[]): Promise<SidebarView> {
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
      list = next
      await sidebar.load()
      stubRects(sidebar)
      return sidebar
    }

    function dropAt(sidebar: SidebarView, index: number, clientY: number): void {
      const target = rowElements(sidebar)[index]!
      target.dispatchEvent(new MouseEvent('dragover', { bubbles: true, clientY }))
      target.dispatchEvent(new MouseEvent('drop', { bubbles: true, clientY }))
    }

    it('moves the row the drag started on, though another row now sits at its index', async () => {
      const mutations: Mutation[] = []
      const sidebar = await dragThenReload([three[0]!, three[2]!, three[1]!], mutations)

      dropAt(sidebar, 0, 4)

      expect(mutations).toEqual([{ op: 'moveRoots', ids: ['c'], beforeID: 'a', group: null }])
      sidebar.dispose()
    })

    // A replaced row's `dragend` never reaches the list, so the drag it ended still looks live.
    it('ignores a drag of something else, even while a row drag looks live', async () => {
      const mutations: Mutation[] = []
      const sidebar = await dragThenReload(three, mutations)
      const row = rowElements(sidebar)[0]!
      const fire = (type: string, types: string[]): void => {
        const event = new MouseEvent(type, { bubbles: true, clientY: 4 })
        Object.defineProperty(event, 'dataTransfer', { value: { dropEffect: 'none', types } })
        row.dispatchEvent(event)
      }

      fire('dragover', ['Files'])
      expect(sidebar.el.querySelectorAll('[data-drop]')).toHaveLength(0)
      fire('drop', ['Files'])
      expect(mutations).toEqual([])

      fire('drop', [ROW_DRAG_TYPE])
      expect(mutations).toEqual([{ op: 'moveRoots', ids: ['c'], beforeID: 'a', group: null }])
      sidebar.dispose()
    })

    // Below the last row, which is a live insertion point for every row still in the list — so a
    // refusal here can only come from the dragged id being gone.
    it('drops nothing when the dragged row has left the list', async () => {
      const mutations: Mutation[] = []
      const sidebar = await dragThenReload([three[0]!, three[1]!], mutations)

      dropAt(sidebar, 1, 2 * ROW_HEIGHT - 4)

      expect(mutations).toEqual([])
      sidebar.dispose()
    })
  })
})

describe('SidebarView selection pushed from the main process', () => {
  async function sidebarWithPush(
    workspaces: Workspace[],
    onSelect: (workspace: Workspace | null) => void,
  ): Promise<{ sidebar: SidebarView; push: (id: string) => void }> {
    let handler: ((id: string) => void) | null = null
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
    return { sidebar, push: (id: string) => handler?.(id) }
  }

  // The push arrives a tick after the `config:changed` that the same write broadcast, so the
  // `load()` that event started has not resolved yet. Without the re-read in `selectFromMain` the
  // list still lacks the new id and the guard below it drops the selection: Add Workspace would add
  // a row and select nothing. The fixture has to change between the two reads for that to show.
  it('re-reads before it selects, so a row added a tick ago is already there', async () => {
    const before = [workspace({ id: 'a', name: 'a' })]
    const after = [...before, workspace({ id: 'b', name: 'b', path: '~/b' })]
    let reads = 0
    let handler: ((id: string) => void) | null = null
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

    handler!('b')
    await tick()

    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'b' }))
    expect(rowLabels(sidebar)).toEqual(['a', 'b'])
    sidebar.dispose()
  })

  // An archived workspace is in the list but has no row, so selecting it would leave the workspace
  // column rendering something the sidebar does not show.
  it.each(['nope', 'b'])('ignores a push naming %s, which has no row', async (id) => {
    const onSelect = vi.fn()
    const { sidebar, push } = await sidebarWithPush(
      [workspace({ id: 'a', name: 'a' }), workspace({ id: 'b', name: 'b', path: '~/b', archivedAt: 810644285 })],
      onSelect,
    )

    push(id)
    await tick()

    expect(onSelect).not.toHaveBeenCalled()
    expect(selectedRows(sidebar)).toHaveLength(0)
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
    expect(addWorktreeButtons(sidebar.el)).toHaveLength(1)

    await sidebar.load()

    expect(sidebar.el.textContent).toContain('steward')
    expect(addWorktreeButtons(sidebar.el)).toHaveLength(0)
    sidebar.dispose()
  })

  // A remote workspace that is not a git repo has none: the reload test at the end of this block.
  it('is present for a remote workspace that is a git repo', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward', remoteCommand: 'orb -m dev-vm' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), gitRepos: () => Promise.resolve(['a']) }))
    const sidebar = newSidebar()
    await sidebar.ready
    await sidebar.gitRepoIDsReady
    expect(addWorktreeButtons(sidebar.el)).toHaveLength(1)
    sidebar.dispose()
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

    const button = addWorktreeButton(sidebar.el)
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(queryByRole(document, 'dialog', { name: 'New Worktree' })).not.toBeNull()
    expect(quickCreate).not.toHaveBeenCalled()
    getByRole(getByRole(document, 'dialog', { name: 'New Worktree' }), 'button', { name: 'Cancel' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(queryByRole(document, 'dialog', { name: 'New Worktree' })).toBeNull()

    button.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    await tick()

    expect(quickCreate).toHaveBeenCalledWith('a')
    expect(queryByRole(document, 'dialog', { name: 'New Worktree' })).toBeNull()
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

    const buttons = addWorktreeButtons(sidebar.el)
    buttons[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    buttons[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))

    expect(quickCreate).toHaveBeenCalledWith('a')
    expect(quickCreate).toHaveBeenCalledWith('b')

    resolvers.get('a')!('refused: taken')
    await tick()
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe('refused: taken')

    resolvers.get('b')!(null)
    await tick()
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe('refused: taken')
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
    expect(addWorktreeButtons(sidebar.el)).toHaveLength(2)
    expect(queryAllByRole(sidebar.el, 'progressbar', { name: 'Creating worktree' })).toHaveLength(0)

    pushWorktreeState({ creatingParentIDs: ['a'] })

    const remaining = addWorktreeButtons(sidebar.el)
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.closest('[data-kind]')?.textContent).toContain('other')
    expect(queryAllByRole(sidebar.el, 'progressbar', { name: 'Creating worktree' })).toHaveLength(1)

    pushWorktreeState({ creatingParentIDs: [] })

    expect(addWorktreeButtons(sidebar.el)).toHaveLength(2)
    expect(queryAllByRole(sidebar.el, 'progressbar', { name: 'Creating worktree' })).toHaveLength(0)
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

    addWorktreeButton(sidebar.el).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    getByRole(document, 'tab', { name: 'Blank' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const nameInput = getByLabel(getByRole(document, 'tabpanel', { name: 'Blank' }), 'Name') as HTMLInputElement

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

    addWorktreeButton(sidebar.el).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    const folderInput = getByRole(getByRole(document, 'group', { name: 'Folder' }), 'textbox') as HTMLInputElement
    // stubApi's home is '/Users/test' — the correct expansion of '~/code/steward'.
    folderInput.value = '/Users/test/code/steward/sub'
    folderInput.dispatchEvent(new Event('input', { bubbles: true }))

    // The error line's text is static ("That folder is outside …"); only its visibility toggles.
    expect(getByText(document, /^That folder is outside /).hidden).toBe(true)
    sidebar.dispose()
  })

  // The Folder row (and with it, whether Create can even see a folder to root a plain
  // worktree at) is gated on isPlainWorktree, which the sidebar computes from gitRepoIDs.
  it('shows the Folder row for a non-git parent and hides it for a git repo', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }) }))
    const plain = newSidebar()
    await plain.ready
    addWorktreeButton(plain.el).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(queryByRole(document, 'group', { name: 'Folder' })).not.toBeNull()
    plain.dispose()

    vi.stubGlobal(
      'steward',
      stubApi({
        read: () => Promise.resolve({ ok: true, workspaces: fixture }),
        gitRepos: () => Promise.resolve(['a']),
      }),
    )
    const repo = newSidebar()
    await repo.ready
    await repo.gitRepoIDsReady
    addWorktreeButton(repo.el).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(queryByRole(document, 'group', { name: 'Folder' })).toBeNull()
    repo.dispose()
  })

  // The Existing tab's list has to come from `worktrees.existing(parentID)`, read lazily: no call at
  // sheet-open time, one per visit. A worktree made in a terminal while the sheet sits open has to
  // appear on the next visit, so a promise hoisted out of the closure and cached from the first
  // visit fails here, though it would still pass `newWorktreeSheet.test.ts`.
  it('feeds the Existing tab worktrees.existing(parentID), read on every visit and not before', async () => {
    const fixture = [workspace({ id: 'a', name: 'steward' })]
    const existing = vi.fn((parentID: string) =>
      Promise.resolve({ type: 'worktrees' as const, worktrees: [{ path: `/found/${parentID}`, branch: 'found-branch' }] }),
    )
    vi.stubGlobal(
      'steward',
      stubApi({ read: () => Promise.resolve({ ok: true, workspaces: fixture }), gitRepos: () => Promise.resolve(['a']), worktrees: { existing } }),
    )
    const sidebar = newSidebar()
    await sidebar.ready
    await sidebar.gitRepoIDsReady

    addWorktreeButton(sidebar.el).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(existing).not.toHaveBeenCalled()

    const existingTab = getByRole(document, 'tab', { name: 'Existing' })
    existingTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(existing.mock.calls).toEqual([['a']])
    getByRole(document, 'button', { name: 'found-branch' })

    getByRole(document, 'tab', { name: 'Blank' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    existingTab.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(existing).toHaveBeenCalledTimes(2)
    sidebar.dispose()
  })

  // The "+"'s presence entry in rowKey is nearly redundant with canMutate/gitRepoIDs — it is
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
    expect(addWorktreeButtons(sidebar.el)).toHaveLength(1)

    await sidebar.load()

    expect(addWorktreeButtons(sidebar.el)).toHaveLength(0)
    sidebar.dispose()
  })
})

// That the sheet's `loadUsedNames` gets `null` ("could not tell") and not an empty `Set` is
// proved in `sidebarUsedNamesWiring.test.ts`.

describe('the worktree error alert', () => {
  it('renders a flow error; OK calls dismissError; the next queued error shows; the overlay closes with the last', async () => {
    const dismissError = vi.fn()
    vi.stubGlobal('steward', stubApi({ worktrees: { dismissError } }))
    const sidebar = newSidebar()
    await sidebar.ready

    expect(isOverlayOpen()).toBe(false)
    pushWorktreeState({ errors: ['first failure', 'second failure'] })
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe('first failure')
    expect(isOverlayOpen()).toBe(true)

    getByRole(sidebar.el, 'button', { name: 'OK' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(dismissError).toHaveBeenCalledOnce()

    // The stub doesn't drop the queue's own head itself — simulate main re-pushing the state with
    // the oldest error gone, the way `worktrees:dismissError` really behaves.
    pushWorktreeState({ errors: ['second failure'] })
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe('second failure')

    // `registerOverlay` and its unregister must balance: a leak is module state shared by this file.
    pushWorktreeState({ errors: [] })
    expect(isOverlayOpen()).toBe(false)
    sidebar.dispose()
  })

  // A local refusal shows ahead of an already-queued flow error — direct feedback for the click just
  // made — and dismissing it reveals the queued one underneath. Dismissal must route to the source
  // actually showing: routed through dismissError, the refusal would stay set forever, since
  // `renderWorktreeAlert` early-returns on an unchanged message.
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
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe('queued flow error')

    addWorktreeButton(sidebar.el)
      .dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }))
    await tick()
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe('refused: taken')

    getByRole(sidebar.el, 'button', { name: 'OK' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(dismissError).not.toHaveBeenCalled()
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe('queued flow error')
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

    createBlankWorktree(sidebar.el, 'my-worktree')
    sidebar.dispose()
    resolveCreate!('refused after dispose')
    await tick()

    expect(queryByRole(sidebar.el, 'alertdialog')).toBeNull()
    expect(isOverlayOpen()).toBe(false)
  })

  it('does not dismiss on an outside click; Escape dismisses through the same path OK uses', async () => {
    const dismissError = vi.fn()
    vi.stubGlobal('steward', stubApi({ worktrees: { dismissError } }))
    const sidebar = newSidebar()
    await sidebar.ready
    pushWorktreeState({ errors: ['boom'] })

    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(queryByRole(sidebar.el, 'alertdialog')).not.toBeNull()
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

    getByRole(sidebar.el, 'button', { name: 'Copy' }).dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    )

    expect(writeText).toHaveBeenCalledWith('run: git worktree remove --force /path')
    sidebar.dispose()
  })

  it('offers Force Delete, with Cancel in place of OK, for a delete that --force overrides', async () => {
    const forceDelete = vi.fn(() => Promise.resolve(null))
    const dismissError = vi.fn()
    vi.stubGlobal('steward', stubApi({ worktrees: { forceDelete, dismissError } }))
    const sidebar = newSidebar()
    await sidebar.ready
    pushWorktreeState({ errors: ['boom'] })
    expect(queryAllByRole(getByRole(sidebar.el, 'alertdialog'), 'button').map((b) => b.textContent)).toEqual(['Copy', 'OK'])

    pushWorktreeState({ errors: ['dirty, use --force'], errorForceDeleteID: 'wt' })
    let alert = getByRole(sidebar.el, 'alertdialog')
    getByRole(alert, 'button', { name: 'Cancel' }).click()
    expect(dismissError).toHaveBeenCalledOnce()
    dismissError.mockClear()

    pushWorktreeState({ errors: ['dirty again, use --force'], errorForceDeleteID: 'wt' })
    alert = getByRole(sidebar.el, 'alertdialog')
    expect(queryAllByRole(alert, 'button').map((b) => b.textContent)).toEqual(['Copy', 'Cancel', 'Force Delete'])
    expect(alert.textContent).toContain('You cannot undo it.')

    getByRole(alert, 'button', { name: 'Force Delete' }).click()
    getByRole(alert, 'button', { name: 'Force Delete' }).click()
    expect(forceDelete).toHaveBeenCalledTimes(1)
    expect(forceDelete).toHaveBeenCalledWith('wt')
    expect(dismissError).not.toHaveBeenCalled()

    getByRole(alert, 'button', { name: 'Cancel' }).click()
    expect(dismissError).not.toHaveBeenCalled()
    sidebar.dispose()
  })

  it('hides Force Delete while a local refusal is the message on screen', async () => {
    vi.stubGlobal('steward', stubApi({}))
    const sidebar = newSidebar()
    await sidebar.ready
    sidebar.showWorktreeRefusal('local refusal')
    pushWorktreeState({ errors: ['dirty, use --force'], errorForceDeleteID: 'wt' })

    const alert = getByRole(sidebar.el, 'alertdialog')
    expect(alert.textContent).toContain('local refusal')
    expect(queryAllByRole(alert, 'button').map((b) => b.textContent)).toEqual(['Copy', 'OK'])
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

    createBlankWorktree(sidebar.el, 'my-worktree')
    await tick()

    expect(create).toHaveBeenCalledWith('a', { kind: 'blank', name: 'my-worktree' }, '')
    expect(descriptionOf(getByRole(sidebar.el, 'alertdialog'))).toBe(
      "Can't create a worktree: unknown workspace.",
    )
    sidebar.dispose()
  })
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
    return queryAllByRole(sidebar.el, 'progressbar', { name: 'Working' }).map(
      (el) => el.closest('[data-kind]')?.textContent ?? '',
    )
  }

  it.each([
    ['archiving', 'archivingIDs', 'a1', 'fix'],
    ['removing', 'removingIDs', 'a2', 'other'],
  ] as const)('spins the %s row only, and stops when the id leaves the set', async (_flow, key, id, label) => {
    const sidebar = await open()
    expect(spinningRows(sidebar)).toEqual([])

    pushWorktreeState({ [key]: [id] })
    expect(spinningRows(sidebar)).toEqual([label])

    pushWorktreeState({ [key]: [] })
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
    return queryAllByLabel(sidebar.el, /^Auto-pull/).map((el) => ({
      row: rowName(el),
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

    expect(rowName(getByRole(sidebar.el, 'img', { name: 'Auto-pull in progress' }))).toBe('steward')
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
    return getByRole(getByRole(sidebar.el, 'alertdialog'), 'button', { name: label })
  }

  function alertMessage(sidebar: SidebarView): string {
    return descriptionOf(getByRole(sidebar.el, 'alertdialog'))
  }

  it('names the worktree and carries both paragraphs, the terminal-history caveat included', async () => {
    const sidebar = await open()

    pushWorktreeState({ confirmingDirtyArchive: dirty })

    getByText(getByRole(sidebar.el, 'alertdialog'), 'Archive worktree with uncommitted changes?')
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

  it('advances the queue on a backdrop click, but not on a click inside the alert', async () => {
    const advanceDirtyArchive = vi.fn()
    const sidebar = await open({ advanceDirtyArchive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    getByRole(sidebar.el, 'alertdialog').dispatchEvent(new Event('click', { bubbles: true }))
    expect(advanceDirtyArchive).not.toHaveBeenCalled()

    getByRole(sidebar.el, 'alertdialog').parentElement!.dispatchEvent(new Event('click', { bubbles: true }))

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

    expect(queryAllByRole(sidebar.el, 'alertdialog')).toHaveLength(1)
    expect(alertMessage(sidebar)).toContain('"other-thing"')

    pushWorktreeState({ confirmingDirtyArchive: null })
    expect(queryAllByRole(sidebar.el, 'alertdialog')).toHaveLength(0)
    sidebar.dispose()
  })

  // `worktrees:archive` refuses an invalid id, an unreadable config or an unknown workspace *before*
  // it commits or advances, so no push clears the confirmation while the refusal lands. Two
  // backdrops at one z-index is what the guard forbids, so the refusal is held, not dropped, and
  // surfaces the moment the confirmation clears.
  it('holds a refusal from the commit behind the confirmation, and shows it once that clears', async () => {
    const commitArchive = vi.fn(() => Promise.resolve("Can't archive the worktree: unknown workspace."))
    const sidebar = await open({ commitArchive })

    pushWorktreeState({ confirmingDirtyArchive: dirty })
    alertButton(sidebar, 'Archive').dispatchEvent(new Event('click', { bubbles: true }))
    await tick()

    expect(queryAllByRole(sidebar.el, 'alertdialog')).toHaveLength(1)
    expect(alertMessage(sidebar)).toContain('"fix-thing"')

    pushWorktreeState({ confirmingDirtyArchive: null })

    expect(alertMessage(sidebar)).toBe("Can't archive the worktree: unknown workspace.")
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

    expect(queryAllByRole(sidebar.el, 'alertdialog')).toHaveLength(1)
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

    expect(queryByRole(sidebar.el, 'alertdialog')).toBeNull()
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

  function worktreeRowEl(sidebar: SidebarView): HTMLElement {
    return row(sidebar, 'fix')
  }

  afterEach(() => {
    pullRequestHandlers.clear()
    ciPollHandlers.clear()
    viewerLoginHandlers.clear()
  })

  it('shows the discovered PR, then the poll PR over it — a merged poll shadowing a discovered open PR', async () => {
    const sidebar = await open()
    expect(queryByText(worktreeRowEl(sidebar), /^#\d+$/)).toBeNull()

    push(pullRequestHandlers, { a1: pullRequest() })
    expect(getByText(worktreeRowEl(sidebar), /^#\d+$/).textContent).toBe('#42')
    expect(queryByText(worktreeRowEl(sidebar), /^(Merged|Closed)$/)).toBeNull()

    push(ciPollHandlers, { a1: poll({ pullRequest: pullRequest({ state: 'MERGED' }) }) })
    expect(getByText(worktreeRowEl(sidebar), /^(Merged|Closed)$/).textContent).toBe('Merged')
    sidebar.dispose()
  })

  it('re-renders when only the PR changes', async () => {
    const sidebar = await open()
    push(pullRequestHandlers, { a1: pullRequest() })
    push(pullRequestHandlers, { a1: pullRequest({ title: 'Renamed' }) })
    expect(queryByText(worktreeRowEl(sidebar), 'Renamed')?.textContent).toBe('Renamed')
    sidebar.dispose()
  })

  it('re-renders when only the CI status changes', async () => {
    const sidebar = await open()
    push(ciPollHandlers, { a1: poll({ ciStatus: 'running' }) })
    push(ciPollHandlers, { a1: poll({ ciStatus: 'failed' }) })
    getByRole(worktreeRowEl(sidebar), 'img', { name: 'CI failed' })
    sidebar.dispose()
  })

  it('shows the author before the login lands', async () => {
    const sidebar = await open()
    push(ciPollHandlers, { a1: poll() })
    expect(getByLabel(worktreeRowEl(sidebar), 'Opened by alice').textContent).toBe('alice')
    sidebar.dispose()
  })

  it('shows no approval until the login lands after the poll, then replaces the work status', async () => {
    const sidebar = await open()
    push(ciPollHandlers, { a1: poll({ reviews: approvedByMe }) })
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: /pull request/ })).toBeNull()
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: 'Waiting for CI' })).not.toBeNull()

    push(viewerLoginHandlers, ME)
    getByRole(worktreeRowEl(sidebar), 'img', { name: 'You approved this pull request' })
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: 'Waiting for CI' })).toBeNull()
    sidebar.dispose()
  })

  it('re-renders when only the approval changes', async () => {
    const sidebar = await open()
    push(viewerLoginHandlers, ME)
    push(ciPollHandlers, { a1: poll({ pullRequest: pullRequest({ author: { login: 'me' } }) }) })
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: /pull request/ })).toBeNull()

    // The login, the PR and the CI status are unchanged; only the reviews approve now.
    push(ciPollHandlers, {
      a1: poll({ pullRequest: pullRequest({ author: { login: 'me' } }), reviews: [{ author: { login: 'bob' }, state: 'APPROVED', submittedAt: '2026-09-01T10:00:00Z' }] }),
    })
    getByRole(worktreeRowEl(sidebar), 'img', { name: 'Your pull request is approved' })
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
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: 'Waiting for CI' })).not.toBeNull()

    list = fixture.map((entry) => (entry.id === 'a1' ? { ...entry, workStatus: null } : entry))
    for (const cb of [...changed]) cb()
    await tick()
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: 'Waiting for CI' })).toBeNull()
    sidebar.dispose()
  })

  it('re-renders when only Permanent changes', async () => {
    let list = fixture
    const changed = new Set<() => void>()
    const sidebar = await open({
      read: () => Promise.resolve({ ok: true, workspaces: list }),
      onChanged: (cb) => {
        changed.add(cb)
        return () => changed.delete(cb)
      },
    })
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: 'Permanent' })).toBeNull()

    list = fixture.map((entry) => (entry.id === 'a1' ? { ...entry, permanent: true } : entry))
    for (const cb of [...changed]) cb()
    await tick()
    expect(queryByRole(worktreeRowEl(sidebar), 'img', { name: 'Permanent' })).not.toBeNull()
    sidebar.dispose()
  })

  it('shows the recheck spinner while Sync PR State runs, and clears it when it resolves', async () => {
    let finish!: () => void
    const recheckPullRequest = vi.fn((_id: string) => new Promise<void>((resolve) => (finish = resolve)))
    const sidebar = await open({ recheckPullRequest, branches: () => Promise.resolve({ a1: 'fix' }) })
    document.body.append(sidebar.el)
    worktreeRowEl(sidebar).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    pickMenuItem('GitHub ▸')
    pickMenuItem('Sync PR State')

    expect(recheckPullRequest).toHaveBeenCalledWith('a1')
    expect(queryByRole(worktreeRowEl(sidebar), 'progressbar', { name: 'Checking pull request state…' })).not.toBeNull()

    // A second pick while the first runs starts nothing, so the first cannot end the second's spinner.
    worktreeRowEl(sidebar).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    pickMenuItem('GitHub ▸')
    pickMenuItem('Sync PR State')
    expect(recheckPullRequest).toHaveBeenCalledOnce()

    finish()
    await tick()
    expect(queryByRole(worktreeRowEl(sidebar), 'progressbar', { name: 'Checking pull request state…' })).toBeNull()
    sidebar.dispose()
    document.body.replaceChildren()
  })

  it('ends the recheck spinner when the bridge call rejects', async () => {
    const sidebar = await open({ recheckPullRequest: () => Promise.reject(new Error('no handler')), branches: () => Promise.resolve({ a1: 'fix' }) })
    document.body.append(sidebar.el)
    worktreeRowEl(sidebar).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
    pickMenuItem('GitHub ▸')
    pickMenuItem('Sync PR State')
    await tick()

    expect(queryByRole(worktreeRowEl(sidebar), 'progressbar', { name: 'Checking pull request state…' })).toBeNull()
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
  function hover(sidebar: SidebarView, name: string): void {
    getByText(sidebar.el, name).dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  }

  const sheet = (): Element | null => queryByRole(document, 'tooltip')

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

    hover(sidebar, 'fix')
    expect(sheet()).toBeNull()

    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(getByRole(getByRole(sheet()!, 'group', { name: 'Branch' }), 'definition').textContent).toBe('fix/the-dot')
    expect(getByText(sheet()!, /^#\d+$/).textContent).toBe('#42')
    expect(getByRole(sheet()!, 'group', { name: 'Checks' }).textContent).toBe('6/6 checks')
    expect(getAllByRole(sheet()!, 'listitem').map((chip) => chip.textContent)).toEqual(['bobapproved', 'carolpending'])
    sidebar.dispose()
  })

  it('shows what Claude reported, and follows a new report while the card is open', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    pushState({ running: ['a1'], attention: ['a1'], working: [], done: [], messages: { a1: 'answer: red or blue?' } })
    hover(sidebar, 'fix')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(getByRole(getByRole(sheet()!, 'group', { name: 'Claude' }), 'definition').textContent).toBe('answer: red or blue?')

    pushState({ running: ['a1'], attention: [], working: [], done: [], messages: {} })
    expect(sheet()).not.toBeNull()
    expect(queryByRole(sheet()!, 'group', { name: 'Claude' })).toBeNull()
    sidebar.dispose()
  })

  it('takes the card away, and drops a pending one, when a drag starts', async () => {
    const sidebar = await open()
    sidebar.setShownStates(ROW_STATES)
    vi.useFakeTimers()
    const drag = (): unknown => getByText(sidebar.el, 'fix').dispatchEvent(new MouseEvent('dragstart', { bubbles: true }))

    hover(sidebar, 'fix')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()
    drag()
    expect(sheet()).toBeNull()

    hover(sidebar, 'fix')
    drag()
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).toBeNull()
    sidebar.dispose()
  })

  // Only worktrees have one — and a pointer that crosses a workspace row on its way out must take
  // the card away rather than leave it hanging over the panes.
  it('shows nothing for a workspace row, and closes an open card when the pointer reaches one', async () => {
    const sidebar = await open()
    vi.useFakeTimers()

    hover(sidebar, 'steward')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).toBeNull()

    hover(sidebar, 'fix')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    hover(sidebar, 'steward')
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
    hover(sidebar, 'fix')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(queryByText(sheet()!, /^#\d+$/)).toBeNull()

    const before = row(sidebar, 'fix')
    push(pullRequestHandlers, { a1: pullRequest() })

    expect(row(sidebar, 'fix')).not.toBe(before)
    expect(getByText(sheet()!, /^#\d+$/).textContent).toBe('#42')
    sidebar.dispose()
  })

  it('closes the card after the grace period when the pointer leaves the list', async () => {
    const sidebar = await open()
    vi.useFakeTimers()
    hover(sidebar, 'fix')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    rowElements(sidebar)[0]!.parentElement!.dispatchEvent(new MouseEvent('mouseleave'))
    vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS)

    expect(sheet()).toBeNull()
    sidebar.dispose()
  })

  // The card is positioned against a row's viewport rectangle, so a scroll leaves it pointing at
  // nothing; `.sidebar` is the scrollport, not `.sidebar-list`. The row menu opens over it.
  it.each([
    ['the sidebar scrolls', (sidebar: SidebarView) => sidebar.el.dispatchEvent(new Event('scroll'))],
    ['the row menu opens', (sidebar: SidebarView) => row(sidebar, 'fix').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))],
    ['the row is selected', (sidebar: SidebarView) => row(sidebar, 'fix').dispatchEvent(new MouseEvent('click', { bubbles: true }))],
    ['the sidebar is disposed', (sidebar: SidebarView) => sidebar.dispose()],
  ])('closes the card when %s', async (_name, act) => {
    const sidebar = await open()
    vi.useFakeTimers()
    hover(sidebar, 'fix')
    vi.advanceTimersByTime(HOVER_SHEET_DELAY_MS)
    expect(sheet()).not.toBeNull()

    act(sidebar)

    expect(sheet()).toBeNull()
    sidebar.dispose()
  })
})

describe('the rail logo read', () => {
  // The positive control for the never-settling read in the first `SidebarView` test.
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
    await until(() => sidebar.el.querySelector('img') !== null)
    expect(sidebar.el.querySelector('img')?.getAttribute('src')).toContain('acme.png')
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
    await until(() => sidebar.el.querySelector('img') !== null)

    releases[0]!({ a: 'https://github.com/stale.png' })
    await tick()
    expect(sidebar.el.querySelector('img')?.getAttribute('src')).toContain('newer.png')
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
    expect(banner(sidebar)).toBeNull()
    expect(row(sidebar, 'steward').getAttribute('data-initial')).toBe('S')
    sidebar.dispose()
    document.body.replaceChildren()
  })
})

function unparkPrompt(sidebar: SidebarView): HTMLElement | null {
  return queryAllByRole(sidebar.el, 'alertdialog').find((el) => el.textContent?.includes('Unpark')) ?? null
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
    expect(queryAllByRole(sidebar.el, 'alertdialog')).toHaveLength(1)

    const keep = getByRole(unparkPrompt(sidebar)!, 'button', { name: 'Keep Parked' })
    keep.click()
    expect(unparkPrompt(sidebar)).toBeNull()
    expect(queryByRole(sidebar.el, 'alertdialog')?.textContent).toContain('Worktree Error')
    sidebar.dispose()
  })

  it('closes when the selected workspace leaves the list', async () => {
    const state = { workspaces: [workspace({ id: 'a', parked: true }), workspace({ id: 'b', name: 'other' })] }
    vi.stubGlobal('steward', stubApi({ read: () => Promise.resolve({ ok: true, workspaces: state.workspaces }) }))
    const sidebar = newSidebar()
    await sidebar.ready
    toggleFilter(sidebar, 'Parked')
    row(sidebar, 'steward').dispatchEvent(new Event('click', { bubbles: true }))
    sidebar.offerUnpark('a')
    expect(unparkPrompt(sidebar)).not.toBeNull()

    state.workspaces = [workspace({ id: 'b', name: 'other' })]
    await sidebar.load()
    expect(unparkPrompt(sidebar)).toBeNull()
    expect(isOverlayOpen()).toBe(false)
    sidebar.dispose()
  })
})
