import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ArchivedWorktreesView, archivedAge, deletionPill } from '../../../src/renderer/archivedList.ts'
import { isOverlayOpen } from '../../../src/renderer/overlay.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { getAllByRole, getByRole, getByText, nameOf, queryAllByRole, queryByRole, queryByText } from '../helpers/query.ts'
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
  return stubStewardApi({
    workspaces: {
      read: () => harness.read(),
      mutate: (mutation: Mutation) => {
        harness.mutations.push(mutation)
        return Promise.resolve({ outcome: 'written' as const })
      },
      remove: (id: string) => harness.remove(id),
      onChanged: (cb: () => void) => {
        harness.changed.add(cb)
        return () => harness.changed.delete(cb)
      },
    },
    worktrees: {
      delete: (id: string) => harness.deleteWorktree(id),
      onStateChanged: (cb: (state: WorktreeFlowsState) => void) => {
        harness.worktreeState.add(cb)
        return () => harness.worktreeState.delete(cb)
      },
    },
  })
}

async function openList(workspaces: Workspace[]): Promise<ArchivedWorktreesView> {
  vi.stubGlobal('steward', stubApi(workspaces))
  const view = new ArchivedWorktreesView()
  document.body.append(view.el)
  await view.ready
  return view
}

function rowNames(view: ArchivedWorktreesView): string[] {
  return queryAllByRole(view.el, 'group').map(nameOf)
}

function buttonIn(view: ArchivedWorktreesView, index: number, label: string): HTMLElement {
  return getByRole(getAllByRole(view.el, 'group')[index]!, 'button', { name: label })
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
    expect(getByText(getAllByRole(view.el, 'group')[0]!, /^steward · archived /)).not.toBeNull()
    view.dispose()
  })

  it('shows the newest ten, and each Show More adds ten until none are left', async () => {
    const archived = Array.from({ length: 25 }, (_, i) =>
      workspace({ id: `w${i}`, name: `wt-${i}`, parentID: 'a', archivedAt: 1000 - i }),
    )
    const view = await openList([workspace({ id: 'a' }), ...archived])
    const more = (): HTMLElement | null => queryByRole(view.el, 'button', { name: /^Show \d+ more$/ })

    expect(rowNames(view)).toEqual(archived.slice(0, 10).map((w) => w.name))
    expect(more()?.textContent).toBe('Show 10 more')

    more()!.click()
    expect(rowNames(view)).toHaveLength(20)
    expect(more()?.textContent).toBe('Show 5 more')
    expect(document.activeElement, 'focus stays on Show More').toBe(more())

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

    expect(queryAllByRole(view.el, 'group')).toHaveLength(0)
    expect(getByText(view.el, 'No Archived Worktrees').textContent).toBe('No Archived Worktrees')
    expect(getByText(view.el, /^Archive a worktree/).textContent).toBe(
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

  // `Delete…` goes through `worktrees:delete`, whose flow confirms in main and then takes the
  // worktree off disk. A config-only `{ op: 'remove' }` would leave the folder behind.
  it('deletes through the worktree flows, not a config-only remove', async () => {
    const view = await openList(fixture)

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

    const failure = queryByRole(view.el, 'alert')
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

    const row = (name: string): HTMLElement => getByRole(view.el, 'group', { name })
    expect(row('archived-last').querySelector('.archived-row__spinner')).not.toBeNull()
    expect(queryAllByRole(row('archived-last'), 'button')).toHaveLength(0)
    // The other row is untouched: the spinner is keyed by id, not by "a delete is running".
    expect(row('archived-first').querySelector('.archived-row__spinner')).toBeNull()

    pushWorktreeState({ removingIDs: [] })

    expect(row('archived-last').querySelector('.archived-row__spinner')).toBeNull()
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

    expect(view.el.querySelector('.archived-row__meta')?.textContent).toBe('steward · archived 2 days ago')
    expect(view.el.querySelector('.archived-row__pill')?.textContent).toBe('Deletes in 5 days')
    expect(view.el.querySelector('.archived-row__pill--soon')).toBeNull()
    expect(getByText(view.el, '1 total')).toBeDefined()
    view.dispose()
  })

  // Through the row rather than the formatter: the caption reads the same predicate
  // the purge does, so an archived root — which the purge now skips — is not shown a deadline.
  it('shows an archived root its age and no deadline', async () => {
    const now = toReferenceDate(Date.now())
    const view = await openList([workspace({ id: 'root', name: 'orphaned', archivedAt: now - 2 * 24 * 60 * 60 })])

    expect(view.el.querySelector('.archived-row__meta')?.textContent).toBe('archived 2 days ago')
    expect(view.el.querySelector('.archived-row__pill')).toBeNull()
    view.dispose()
  })

  it('shows a worktree whose parent is gone, with no parent name', async () => {
    const view = await openList([workspace({ id: 'orphan', name: 'orphan', parentID: 'gone', archivedAt: 5 })])

    expect(rowNames(view)).toEqual(['orphan'])
    expect(view.el.querySelector('.archived-row__meta')?.textContent).toMatch(/^archived \d+ years ago$/)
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
    expect(queryByText(view.el, 'No Archived Worktrees')).toBeNull()
    expect(queryByRole(view.el, 'alert')).toBeNull()
    view.dispose()
  })

  it('says so in the body when the first read fails, instead of showing a blank panel', async () => {
    vi.stubGlobal('steward', stubApi(fixture))
    harness.read = () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' })
    const view = new ArchivedWorktreesView()
    document.body.append(view.el)
    await view.ready

    expect(queryByRole(view.el, 'alert')?.textContent).toContain(
      'Could not read workspaces.json: boom',
    )
    expect(queryByText(view.el, 'No Archived Worktrees')).toBeNull()
    expect(queryAllByRole(view.el, 'group')).toHaveLength(0)
    view.dispose()
  })

  it('replaces the failure line with the rows once a read works', async () => {
    vi.stubGlobal('steward', stubApi(fixture))
    harness.read = () => Promise.resolve({ ok: false as const, error: 'boom' })
    const view = new ArchivedWorktreesView()
    document.body.append(view.el)
    await view.ready
    expect(queryByRole(view.el, 'alert')).not.toBeNull()

    harness.read = () => Promise.resolve({ ok: true as const, workspaces: harness.workspaces })
    await view.load()

    expect(queryByRole(view.el, 'alert')).toBeNull()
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
describe('archivedAge and deletionPill', () => {
  const day = 24 * 60 * 60
  // An arbitrary fixed instant on the reference-date clock — no `Date.now()`, so the wording below
  // is the same on every run.
  const now = 800_000_000

  it('reads the archived age and the deletion deadline, in the largest unit that fits', () => {
    expect(archivedAge(now - 2 * day, now)).toBe('archived 2 days ago')
    expect(archivedAge(now, now)).toBe('archived 0 seconds ago')
    expect(deletionPill(now - 2 * day, now, true)).toEqual({ text: 'Deletes in 5 days', soon: false })
    expect(deletionPill(now - 2 * 60 * 60, now, true)).toEqual({ text: 'Deletes in 7 days', soon: false })
    expect(deletionPill(now, now, true)).toEqual({ text: 'Deletes in 1 week', soon: false })
  })

  it('marks two days left or less as soon', () => {
    expect(deletionPill(now - 5 * day + 1, now, true)?.soon).toBe(false)
    expect(deletionPill(now - 5 * day, now, true)).toEqual({ text: 'Deletes in 2 days', soon: true })
    expect(deletionPill(now - 6 * day, now, true)).toEqual({ text: 'Deletes in 1 day', soon: true })
  })

  // A caption read a fraction of a second after the stamp must not lose a whole day, which is what
  // truncating toward zero does.
  it('rounds rather than truncating toward zero', () => {
    expect(deletionPill(now - 2 * day + 0.4, now, true)?.text).toBe('Deletes in 5 days')
  })

  it('says the deletion is pending once the deadline has passed, and gives no pill when the purge never takes the row', () => {
    expect(deletionPill(now - 8 * day, now, true)).toEqual({ text: 'Deletion pending', soon: true })
    expect(deletionPill(now - 7 * day, now, true)).toEqual({ text: 'Deletion pending', soon: true })
    expect(deletionPill(now - 2 * day, now, false)).toBeNull()
  })
})
