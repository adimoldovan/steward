import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { BranchMap } from '../../../src/shared/worktreeBranches.ts'
import { countChecks, type CIPollMap, type ViewerLoginMap } from '../../../src/shared/worktreeCIStatus.ts'
import type { PullRequestMap, WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'
import type { Mutation, MutateOutcome } from '../../../src/shared/workspaceMutate.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { descriptionOf, getByLabel, getByRole, getByText, queryAllByRole, queryByLabel, queryByRole } from '../helpers/query.ts'

/**
 * The row context menus, driven through the real rows: a right-click on the element the sidebar
 * rendered, then a click on the element `openContextMenu` rendered. Nothing here calls a builder
 * directly, so a menu that is built correctly and wired to nothing still fails.
 */

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return makeWorkspace({ id: 'a', name: 'steward', path: '~/code/steward', ...overrides })
}

interface Spies {
  mutations: Mutation[]
  /** What `mutate` answers. A test that cares about a failed write sets it before acting. */
  outcome: MutateOutcome
  remove: Mock<(id: string) => Promise<MutateOutcome>>
  reveal: Mock<(workspaceID: string, filePath: string) => void>
  writeText: Mock<(text: string) => Promise<void>>
  openOnGitHub: Mock<(workspaceID: string) => void>
  openInVSCode: Mock<(workspaceID: string) => void>
  openInITerm: Mock<(workspaceID: string) => void>
  openPullRequest: Mock<(workspaceID: string) => void>
  recheckPullRequest: Mock<(id: string) => Promise<void>>
  rename: Mock<(id: string, newName: string) => Promise<string | null>>
  renameAnswer: string | null
  archive: Mock<(id: string) => Promise<string | null>>
  stop: Mock<(workspaceID: string) => void>
}

let spies: Spies
/** What `terminals.state()` answers when the sidebar reads it. */
let runningIDs: string[] = []

interface PullRequestMaps {
  pullRequests?: PullRequestMap
  ciPolls?: CIPollMap
  viewerLogins?: ViewerLoginMap
}
const stores: GitRepoIDStore[] = []

function stubApi(
  read: () => Promise<Awaited<ReturnType<StewardApi['workspaces']['read']>>>,
  gitRepoIDs: readonly string[] = [],
  branches: BranchMap = {},
  maps: PullRequestMaps = {},
): StewardApi {
  spies = {
    mutations: [],
    outcome: { outcome: 'written' },
    remove: vi.fn(() => Promise.resolve({ outcome: 'refused' } as MutateOutcome)),
    reveal: vi.fn(),
    writeText: vi.fn(() => Promise.resolve()),
    openOnGitHub: vi.fn(),
    openInVSCode: vi.fn(),
    openInITerm: vi.fn(),
    openPullRequest: vi.fn(),
    recheckPullRequest: vi.fn(() => Promise.resolve()),
    rename: vi.fn((_id: string, _newName: string) => Promise.resolve(spies.renameAnswer)),
    renameAnswer: null,
    archive: vi.fn((_id: string) => Promise.resolve(null)),
    stop: vi.fn(),
  }
  // happy-dom ships no clipboard, and `navigator` itself is not writable — the menu reads
  // `navigator.clipboard` at click time, so the property is what has to be replaced.
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: (text: string) => spies.writeText(text) },
  })
  return stubStewardApi({
    workspaces: {
      read,
      gitRepos: () => Promise.resolve([...gitRepoIDs]),
      branches: () => Promise.resolve(branches),
      pullRequests: () => Promise.resolve(maps.pullRequests ?? {}),
      ciPolls: () => Promise.resolve(maps.ciPolls ?? {}),
      viewerLogins: () => Promise.resolve(maps.viewerLogins ?? {}),
      recheckPullRequest: (id: string) => spies.recheckPullRequest(id),
      mutate: (mutation: Mutation) => {
        spies.mutations.push(mutation)
        return Promise.resolve(spies.outcome)
      },
      remove: (id: string) => spies.remove(id),
    },
    worktrees: {
      rename: (id: string, newName: string) => spies.rename(id, newName),
      archive: (id: string) => spies.archive(id),
    },
    uiState: { defaultClaudeCommand: () => Promise.resolve('sv claude') },
    terminals: {
      stop: (workspaceID: string) => spies.stop(workspaceID),
      state: () => Promise.resolve({ running: [...runningIDs], attention: [], working: [], done: [], messages: {} }),
    },
    files: { reveal: (workspaceID: string, filePath: string) => spies.reveal(workspaceID, filePath) },
    external: {
      openInVSCode: (workspaceID: string) => spies.openInVSCode(workspaceID),
      openInITerm: (workspaceID: string) => spies.openInITerm(workspaceID),
      openOnGitHub: (workspaceID: string) => spies.openOnGitHub(workspaceID),
      openPullRequest: (workspaceID: string) => spies.openPullRequest(workspaceID),
    },
  })
}

async function sidebarFor(
  workspaces: Workspace[],
  gitRepoIDs: readonly string[] = [],
  branches: BranchMap = {},
  maps: PullRequestMaps = {},
): Promise<SidebarView> {
  vi.stubGlobal('steward', stubApi(() => Promise.resolve({ ok: true as const, workspaces }), gitRepoIDs, branches, maps))
  const store = new GitRepoIDStore()
  stores.push(store)
  const sidebar = new SidebarView(() => {}, store)
  document.body.append(sidebar.el)
  await sidebar.ready
  await sidebar.gitRepoIDsReady
  // The branch cache's own first read (`workspaces.branches()`) races `ready`/`gitRepoIDsReady`, like
  // `gitRepoIDsReady` did before it had a dedicated promise — flushed here rather than exposing a
  // third one for tests that never touch a worktree row's branch.
  await tick()
  return sidebar
}

/** The first row of `kind`. */
function rowOf(sidebar: SidebarView, kind: 'workspace' | 'worktree'): HTMLElement {
  const row = rowsOf(sidebar, kind)[0]
  if (row === undefined) throw new Error(`No ${kind} row`)
  return row
}

function rowsOf(sidebar: SidebarView, kind: 'workspace' | 'worktree'): HTMLElement[] {
  return [...sidebar.el.querySelectorAll<HTMLElement>(`[data-kind="${kind}"]`)]
}

function menuItem(label: string): HTMLElement | null {
  return queryByRole(document, 'menuitem', { name: label })
}

function checkedItems(): Array<string | null> {
  return queryAllByRole(document, 'menuitem')
    .filter((item) => item.getAttribute('aria-checked') === 'true')
    .map((item) => item.textContent)
}

const NAME_PROMPT = /^(Workspace|Group) name$/

const namePrompt = (): HTMLElement | null => queryByRole(document, 'dialog', { name: NAME_PROMPT })

const namePromptField = (): HTMLInputElement | null =>
  (namePrompt() === null ? null : getByRole(namePrompt()!, 'textbox')) as HTMLInputElement | null

const renameBranchSheet = (): HTMLElement | null => queryByRole(document, 'dialog', { name: 'Rename Branch' })

const settingsPrompt = (): HTMLElement | null => queryByRole(document, 'dialog', { name: 'Workspace Settings' })

const banner = (sidebar: SidebarView): HTMLElement | null => queryByRole(sidebar.el, 'alert')

function rightClick(row: Element): void {
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
}

/** The open menu's entries in order, a separator rendering as `—`. */
function menuEntries(): string[] {
  const menu = queryByRole(document, 'menu')
  if (menu === null) return []
  return [...menu.children].map((child) =>
    child.getAttribute('role') === 'separator' ? '—' : (child.textContent ?? ''),
  )
}

function pick(label: string): void {
  const item = menuItem(label)
  expect(item, `expected a "${label}" item in the open menu`).not.toBeNull()
  item!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 30 }))
}

/** The entries of one submenu of the first worktree row's menu. The submenu stays open. */
function submenuEntries(sidebar: SidebarView, label: string): string[] {
  rightClick(rowOf(sidebar, 'worktree'))
  pick(label)
  return menuEntries()
}

function typeIntoPrompt(value: string): void {
  const field = namePromptField()
  expect(field, 'expected the name prompt to be open').not.toBeNull()
  field!.value = value
  field!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

afterEach(() => {
  for (const store of stores) store.dispose()
  stores.length = 0
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  runningIDs = []
})

const REVEAL = ['Open in VS Code', 'Open in iTerm2', 'Reveal in Finder', 'Copy Path']

describe('the workspace row menu', () => {
  it('has exactly the ported items, in order, with Open on GitHub first on a git repo', async () => {
    const items = [...REVEAL, '—', 'Set to Idle', 'Park', 'Permanent', 'Rename…', 'Group ▸', 'Work Status ▸', 'Settings…', '—', 'Remove from Steward…']
    const plain = await sidebarFor([workspace()])
    rightClick(rowOf(plain, 'workspace'))
    expect(menuEntries()).toEqual(items)
    plain.dispose()

    const git = await sidebarFor([workspace()], ['a'])
    rightClick(rowOf(git, 'workspace'))
    expect(menuEntries()).toEqual(['Open on GitHub', '—', ...items])
    git.dispose()
  })

  it('reveals the workspace’s own folder', async () => {
    const sidebar = await sidebarFor([workspace({ path: '/code/steward' })])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Reveal in Finder')

    expect(spies.reveal).toHaveBeenCalledWith('a', '/code/steward')
    sidebar.dispose()
  })
})

describe('Park', () => {
  it('stops the workspace and writes parked, and a parked row offers Unpark, which only writes', async () => {
    runningIDs = ['a']
    const sidebar = await sidebarFor([workspace()])
    rightClick(rowOf(sidebar, 'workspace'))
    pick('Park')
    expect(spies.stop).toHaveBeenCalledWith('a')
    expect(spies.mutations).toEqual([{ op: 'setParked', id: 'a', parked: true }])
    sidebar.dispose()

    spies.stop.mockClear()
    spies.mutations.length = 0
    const parked = await sidebarFor([workspace({ parked: true })])
    rightClick(rowOf(parked, 'workspace'))
    pick('Unpark')
    expect(spies.stop).not.toHaveBeenCalled()
    expect(spies.mutations).toEqual([{ op: 'setParked', id: 'a', parked: false }])
    parked.dispose()
  })

  it('offers a disabled Unpark on a worktree parked through its root, which writes nothing', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward', parked: true }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    ])
    // The filter hides parked rows by default; show them so the worktree row is there to click.
    sidebar.setShownStates(['active', 'idle', 'parked'])
    rightClick(rowOf(sidebar, 'worktree'))
    pick('State ▸')
    const item = menuItem('Unpark')
    expect(item?.getAttribute('aria-disabled') === 'true').toBe(true)
    pick('Unpark')
    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })
})

describe('Permanent', () => {
  it('writes permanent, and a permanent row has no Park and a disabled Set to Idle', async () => {
    const sidebar = await sidebarFor([workspace()])
    rightClick(rowOf(sidebar, 'workspace'))
    expect(menuItem('Park')).not.toBeNull()
    pick('Permanent')
    expect(spies.mutations).toEqual([{ op: 'setPermanent', id: 'a', permanent: true }])
    sidebar.dispose()

    spies.mutations.length = 0
    runningIDs = ['a']
    const permanent = await sidebarFor([workspace({ permanent: true })])
    rightClick(rowOf(permanent, 'workspace'))
    expect(menuItem('Park')).toBeNull()
    expect(menuItem('Set to Idle')?.getAttribute('aria-disabled')).toBe('true')
    expect(menuItem('Permanent')?.getAttribute('aria-checked')).toBe('true')
    pick('Permanent')
    expect(spies.mutations).toEqual([{ op: 'setPermanent', id: 'a', permanent: false }])
    permanent.dispose()
  })
})

describe('Set to Idle', () => {
  it.each([
    ['workspace', 'a'],
    ['worktree', 'a1'],
  ] as const)('stops a running %s by its own id', async (kind, id) => {
    runningIDs = [id]
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    ])

    rightClick(rowOf(sidebar, kind))
    if (kind === 'worktree') pick('State ▸')
    expect(menuItem('Set to Idle')?.getAttribute('aria-disabled')).not.toBe('true')
    pick('Set to Idle')

    expect(spies.stop.mock.calls).toEqual([[id]])
    sidebar.dispose()
  })

  it('is disabled, and stops nothing, for a workspace that is not running', async () => {
    runningIDs = ['other']
    const sidebar = await sidebarFor([workspace()])

    rightClick(rowOf(sidebar, 'workspace'))
    expect(menuItem('Set to Idle')?.getAttribute('aria-disabled')).toBe('true')
    pick('Set to Idle')

    expect(spies.stop).not.toHaveBeenCalled()
    sidebar.dispose()
  })
})

describe('the worktree row menu', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  it('groups its items into submenus, with no Remove and no Group', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(rowOf(sidebar, 'worktree'))

    expect(menuEntries()).toEqual(['Open ▸', 'Copy ▸', '—', 'State ▸', 'Work Status ▸', '—', 'Rename…', 'Settings…', '—', 'Archive'])
    expect(submenuEntries(sidebar, 'Open ▸')).toEqual(['Open in VS Code', 'Reveal in Finder'])
    expect(submenuEntries(sidebar, 'Copy ▸')).toEqual(['Copy Path'])
    expect(submenuEntries(sidebar, 'State ▸')).toEqual(['Set to Idle', 'Park', 'Permanent', 'On Hold'])
    expect(queryAllByRole(document, 'menu')).toHaveLength(1)
    sidebar.dispose()
  })

  it('copies the branch name, not the worktree’s name', async () => {
    const sidebar = await sidebarFor(fixture, [], { a1: 'fix/the-branch' })

    expect(submenuEntries(sidebar, 'Copy ▸')).toEqual(['Copy Path', 'Copy Branch Name'])
    pick('Copy Branch Name')

    expect(spies.writeText.mock.calls).toEqual([['fix/the-branch']])
    sidebar.dispose()
  })

  // Through `worktrees.archive`, never the bare `{ op: 'archive' }` config write. That write skipped
  // the dirty check and its confirmation, and left the session running. A click that finds nothing
  // to act on is never silent: the channel's refusal is shown.
  it('archives the worktree through the flows, and shows the channel’s refusal', async () => {
    const sidebar = await sidebarFor(fixture)
    spies.archive.mockResolvedValue("Can't archive the worktree: unknown workspace.")

    rightClick(rowOf(sidebar, 'worktree'))
    pick('Archive')
    await tick()

    expect(spies.archive.mock.calls).toEqual([['a1']])
    expect(spies.mutations).toEqual([])
    expect(descriptionOf(getByRole(document, 'alertdialog'))).toBe("Can't archive the worktree: unknown workspace.")
    sidebar.dispose()
  })
})

describe('worktree row Rename…', () => {
  const gitBacked = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  // A branch entry under a plain worktree's id would only exist by a hand-edited config; the guard
  // must hold even then.
  it.each([
    ['opens the branch-rename sheet for a git-backed worktree with a known branch', false, { a1: 'fix-thing' }, true],
    ['falls back to the name prompt when the branch is not yet known', false, {}, false],
    ['falls back to the name prompt for a plain worktree, even with a branch cached under its id', true, { a1: 'fix-thing' }, false],
  ] as const)('%s', async (_name, plainWorktree, branches, branchSheet) => {
    const sidebar = await sidebarFor([gitBacked[0]!, { ...gitBacked[1]!, plainWorktree }], [], branches)

    rightClick(rowOf(sidebar, 'worktree'))
    pick('Rename…')

    expect(renameBranchSheet() !== null).toBe(branchSheet)
    expect(namePrompt() !== null).toBe(!branchSheet)
    sidebar.dispose()
  })

  it('seeds the field from the branch cache, calls worktrees.rename with the trimmed name, and shows a refusal', async () => {
    const sidebar = await sidebarFor(gitBacked, [], { a1: 'fix-thing' })
    spies.renameAnswer = "Can't rename the branch: a sibling already uses that name."

    rightClick(rowOf(sidebar, 'worktree'))
    pick('Rename…')
    const field = getByRole(renameBranchSheet()!, 'textbox') as HTMLInputElement
    expect(field.value).toBe('fix-thing')
    field.value = '  renamed-thing  '
    field.dispatchEvent(new Event('input', { bubbles: true }))
    const confirm = getByRole(renameBranchSheet()!, 'button', { name: 'Rename' }) as HTMLButtonElement
    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()

    expect(spies.rename).toHaveBeenCalledWith('a1', 'renamed-thing')
    expect(descriptionOf(getByRole(document, 'alertdialog'))).toBe(spies.renameAnswer)
    sidebar.dispose()
  })

  it('disables Rename for an empty, invalid, unchanged, or taken name', async () => {
    const withSibling = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
      workspace({ id: 'a2', name: 'other', path: '~/code/steward/other', parentID: 'a' }),
    ]
    const sidebar = await sidebarFor(withSibling, [], { a1: 'fix-thing', a2: 'other-branch' })

    rightClick(rowOf(sidebar, 'worktree'))
    pick('Rename…')
    const field = getByRole(renameBranchSheet()!, 'textbox') as HTMLInputElement
    const confirm = getByRole(renameBranchSheet()!, 'button', { name: 'Rename' }) as HTMLButtonElement
    function typeAndCheck(value: string): boolean {
      field.value = value
      field.dispatchEvent(new Event('input', { bubbles: true }))
      return confirm.disabled
    }

    expect(typeAndCheck('')).toBe(true)
    expect(typeAndCheck('has spaces')).toBe(true)
    expect(typeAndCheck('fix-thing')).toBe(true) // unchanged
    expect(typeAndCheck('other-branch')).toBe(true) // taken by a sibling
    expect(typeAndCheck('renamed-thing')).toBe(false)
    sidebar.dispose()
  })

  // No `<form>` — Return and the button both route through one `commit()`
  // (`newWorktreeSheet.ts`'s own idiom), which re-checks `canRename()` either way. An invalid or
  // unchanged name must not fire on Enter, the same as the disabled button refuses a click.
  it('Return commits a valid name and does nothing for an invalid or unchanged one', async () => {
    const sidebar = await sidebarFor(gitBacked, [], { a1: 'fix-thing' })

    rightClick(rowOf(sidebar, 'worktree'))
    pick('Rename…')
    const field = getByRole(renameBranchSheet()!, 'textbox') as HTMLInputElement

    field.value = 'fix-thing'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(spies.rename).not.toHaveBeenCalled()
    expect(renameBranchSheet()).not.toBeNull()

    field.value = 'has spaces'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(spies.rename).not.toHaveBeenCalled()

    field.value = 'renamed-thing'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.rename).toHaveBeenCalledWith('a1', 'renamed-thing')
    expect(renameBranchSheet()).toBeNull()
    sidebar.dispose()
  })
})

// The same condition that raises the banner hides every mutating item — absent, not
// disabled. The rows the previous good read left
// behind stay on screen, so both menus are still reachable.
// The same condition that raises the banner hides every mutating item — absent, not disabled. The
// rows the previous good read left behind stay on screen, so both menus are still reachable. A
// git row keeps Open on GitHub, which is read-only: gating it on `canMutate` too fails there.
describe('a failed read', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]
  const readOnly = [...REVEAL, '—', 'Set to Idle']

  it.each([
    ['workspace', 'an { ok: false } answer', [], () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' }), readOnly],
    ['workspace', 'a rejected call', [], () => Promise.reject(new Error('workspaces:read is not registered')), readOnly],
    ['worktree', 'an { ok: false } answer', [], () => Promise.resolve({ ok: false as const, error: 'boom' }), ['Open ▸', 'Copy ▸', '—', 'State ▸']],
    ['workspace', 'an { ok: false } answer on a git row', ['a'], () => Promise.resolve({ ok: false as const, error: 'boom' }), ['Open on GitHub', '—', ...readOnly]],
  ] as const)('leaves the %s menu with the read-only items alone after %s', async (kind, _name, gitRepoIDs, read, expected) => {
    const sidebar = await sidebarFor(fixture, gitRepoIDs)
    vi.stubGlobal('steward', { ...window.steward, workspaces: { ...window.steward.workspaces, read } })
    await sidebar.load()
    expect(banner(sidebar)).not.toBeNull()

    rightClick(rowOf(sidebar, kind))

    expect(menuEntries()).toEqual(expected)
    if (kind === 'worktree') expect(submenuEntries(sidebar, 'State ▸')).toEqual(['Set to Idle'])
    sidebar.dispose()
  })
})

describe('the Group submenu', () => {
  // 'Personal' comes first because its member does: `names()` is display order, not alphabetical
  // and not config-file order.
  const fixture = [
    workspace({ id: 'p', name: 'personal-thing', group: 'Personal' }),
    workspace({ id: 'a', name: 'steward', group: 'Work' }),
    workspace({ id: 'b', name: 'other', group: 'Personal' }),
  ]

  function openGroupMenuFor(sidebar: SidebarView, name: string): void {
    rightClick(getByText(sidebar.el, name))
    pick('Group ▸')
  }

  // The stored spelling is padded: the mark has to compare against `resolvedGroup`, not the raw field.
  it('lists the groups in display order and marks the current one', async () => {
    const sidebar = await sidebarFor([fixture[0]!, { ...fixture[1]!, group: '  Work  ' }, fixture[2]!])

    openGroupMenuFor(sidebar, 'steward')

    expect(menuEntries()).toEqual(['Personal', 'Work', '—', 'None', '—', 'New Group…'])
    expect(checkedItems()).toEqual(['Work'])
    sidebar.dispose()
  })

  it.each([
    ['None', null],
    ['Personal', 'Personal'],
  ])('sends setGroup for %s', async (label, group) => {
    const sidebar = await sidebarFor(fixture)

    openGroupMenuFor(sidebar, 'steward')
    pick(label)

    expect(spies.mutations).toEqual([{ op: 'setGroup', id: 'a', group }])
    sidebar.dispose()
  })

  // A group is a name on its members, so there is nothing to collide with: typing an existing name
  // joins that group.
  it.each([
    ['   ', []],
    ['Personal', [{ op: 'setGroup', id: 'a', group: 'Personal' }]],
  ])('sends %j from New Group… as %j', async (typed, expected) => {
    const sidebar = await sidebarFor(fixture)

    openGroupMenuFor(sidebar, 'steward')
    pick('New Group…')
    typeIntoPrompt(typed)

    expect(spies.mutations).toEqual(expected)
    sidebar.dispose()
  })
})

describe('Rename…', () => {
  it('sends the trimmed name', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Rename…')
    typeIntoPrompt('  renamed  ')

    expect(spies.mutations).toEqual([{ op: 'rename', id: 'a', name: 'renamed' }])
    sidebar.dispose()
  })

  it('sends nothing for the same name or for whitespace', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Rename…')
    // The prompt is seeded with the current name, so committing it unchanged is one Return away.
    expect(namePromptField()!.value).toBe('steward')
    typeIntoPrompt('steward')

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Rename…')
    typeIntoPrompt('   ')

    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })
})

describe('the Work Status submenu', () => {
  it.each([
    ['waitingForCI', 'Waiting for CI'],
    [null, 'None'],
  ] as const)('lists every status plus None, marking %s', async (workStatus, checked) => {
    const sidebar = await sidebarFor([workspace({ workStatus })])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Work Status ▸')

    expect(menuEntries()).toEqual(['Waiting for Author Reply', 'Waiting for CI', 'Waiting for Review', 'Work on It Later', '—', 'None'])
    expect(checkedItems()).toEqual([checked])
    sidebar.dispose()
  })

  it.each([
    ['workspace', 'a', 'Waiting for CI', 'waitingForCI'],
    ['workspace', 'a', 'None', null],
    ['worktree', 'a1', 'Waiting for Author Reply', 'waitingForAuthorReply'],
  ] as const)('sends setWorkStatus from a %s row for %s', async (kind, id, label, status) => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward', workStatus: 'workOnItLater' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    ])

    rightClick(rowOf(sidebar, kind))
    pick('Work Status ▸')
    pick(label)

    expect(spies.mutations).toEqual([{ op: 'setWorkStatus', id, status }])
    sidebar.dispose()
  })
})

describe('Settings…', () => {
  function fields(): { claude: HTMLInputElement; remote: HTMLInputElement } {
    const claude = queryByLabel(document, 'Claude Command') as HTMLInputElement | null
    const remote = queryByLabel(document, 'Remote Command') as HTMLInputElement | null
    expect(claude, 'expected the settings prompt to be open').not.toBeNull()
    expect(remote, 'expected the settings prompt to be open').not.toBeNull()
    return { claude: claude!, remote: remote! }
  }

  it('seeds both fields from the current values, blank when null', async () => {
    const sidebar = await sidebarFor([workspace({ claudeCommand: 'claude --model opus', remoteCommand: null })])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Settings…')

    const { claude, remote } = fields()
    expect(claude.value).toBe('claude --model opus')
    expect(remote.value).toBe('')
    sidebar.dispose()
  })

  // An empty claude field means "run the app-wide default" — except on a remote workspace, whose
  // panes run in the VM and so refuse a Mac-side wrapper (`sessions.ts`). The placeholder is the
  // only place the sheet can say which of the two an empty field means.
  it('offers the app-wide default as the placeholder, and plain claude on a remote workspace', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'b', name: 'vm', path: '~/OrbStack/dev-vm/srv/app', remoteCommand: 'orb -m dev-vm' }),
    ])
    const rows = rowsOf(sidebar, 'workspace')

    rightClick(rows[0]!)
    pick('Settings…')
    expect(fields().claude.placeholder).toBe('sv claude')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    rightClick(rows[1]!)
    pick('Settings…')
    expect(fields().claude.placeholder).toBe('claude')
    sidebar.dispose()
  })

  // MUTATION 5: committing the raw field text (dropping the trim/blank-to-null resolve) leaves a
  // trailing space and an empty string — rather than null — in the mutation this asserts against.
  // Return in the remote field sends the claude field too.
  it('trims both fields and collapses blank to null before mutating, from a Return in either field', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Settings…')
    const { claude, remote } = fields()
    claude.value = '  claude --model opus  '
    remote.value = '   '
    remote.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations).toEqual([
      {
        op: 'setWorkspaceSettings',
        id: 'a',
        settings: { claudeCommand: 'claude --model opus', remoteCommand: null, ghCommand: null, browserURL: null, archiveCommand: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
      },
      { op: 'setCommands', id: 'a', commands: [] },
    ])
    sidebar.dispose()
  })

  // Fix round 1, F1 (MAJOR): `setCommands` fires unconditionally on every Done, so an unseeded
  // `initial.commands` would silently wipe every command the workspace had. MUTATION: replacing
  // `commands: commandList(workspace)` with `commands: []` in `sidebar.ts`'s `openSettings` leaves
  // this red — the round-tripped payload would come back empty.
  it('round-trips the workspace\'s existing commands unchanged when Done is clicked without touching them', async () => {
    const commands = [
      { name: 'build', command: 'make build', shortcut: null },
      { name: 'test', command: 'make test', shortcut: 'cmd+shift+t' },
    ]
    const sidebar = await sidebarFor([workspace({ commands })])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Settings…')
    const { claude } = fields()
    claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations).toContainEqual({ op: 'setCommands', id: 'a', commands })
    sidebar.dispose()
  })

  it('seeds the pull requests filter from the legacy toggle and sends the picked one', async () => {
    const sidebar = await sidebarFor([workspace({ pullRequestsEnabled: false })])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Settings…')
    expect((getByRole(getByRole(document, 'radiogroup', { name: 'Pull Requests' }), 'radio', { name: 'Off' }) as HTMLInputElement).checked).toBe(true)
    ;(getByRole(getByRole(document, 'radiogroup', { name: 'Pull Requests' }), 'radio', { name: 'All' }) as HTMLInputElement).click()
    fields().claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a', settings: { pullRequestsFilter: 'all' } })
    sidebar.dispose()
  })

  it('seeds the issue settings and sends them resolved, the board ID trimmed', async () => {
    const sidebar = await sidebarFor([workspace({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' })])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Settings…')
    const issues = (name: string): HTMLInputElement => getByRole(getByRole(document, 'radiogroup', { name: 'Issues' }), 'radio', { name }) as HTMLInputElement
    const board = getByLabel(document, 'Fizzy board ID') as HTMLInputElement
    expect(issues('Off').checked).toBe(true)
    expect(board.value).toBe('b1')
    issues('Fizzy').click()
    board.value = '  b2  '
    fields().claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a', settings: { issuesEnabled: true, issueSource: 'fizzy', fizzyBoardID: 'b2' } })
    sidebar.dispose()
  })

  it.each([
    ['Default URL', 'browserURL', ' http://localhost:3000 ', '  localhost:5173  ', 'localhost:5173'],
    ['gh command', 'ghCommand', '  ghe ', '  ghe2  ', 'ghe2'],
    ['Archive command', 'archiveCommand', 'npx wp-env stop', '  docker compose down  ', 'docker compose down'],
  ] as const)('seeds the %s field as stored, and sends it trimmed, a blanked one as null', async (label, key, stored, typed, sent) => {
    const sidebar = await sidebarFor([workspace({ [key]: stored })])
    const field = (): HTMLInputElement => getByLabel(document, label) as HTMLInputElement
    const commit = (value: string): void => {
      rightClick(rowOf(sidebar, 'workspace'))
      pick('Settings…')
      field().value = value
      field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    }

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Settings…')
    expect(field().value).toBe(stored)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    commit(typed)
    commit('   ')

    const settings = spies.mutations.filter((m) => m.op === 'setWorkspaceSettings')
    expect(settings).toMatchObject([{ settings: { [key]: sent } }, { settings: { [key]: null } }])
    sidebar.dispose()
  })

  // IMPORTANT 4: a plain worktree shares its parent's folder and depends on Claude session pinning,
  // which a remote prefix breaks — `workspaceMutations.ts`'s cascade already skips plain worktrees on
  // a *set* for the same reason. The sheet must not offer a way around that guard.
  it.each([false, true])('is offered on a worktree row, plainWorktree %s, with the remote field only when git-backed', async (plainWorktree) => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a', plainWorktree }),
    ])

    rightClick(rowOf(sidebar, 'worktree'))
    pick('Settings…')

    expect(queryByLabel(document, 'Claude Command')).not.toBeNull()
    expect(queryByLabel(document, 'gh command')).not.toBeNull()
    expect(queryByLabel(document, 'Remote Command') !== null).toBe(!plainWorktree)
    sidebar.dispose()
  })

  it('does not silently drop a plain worktree\'s existing remote command — it round-trips unchanged', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({
        id: 'a1',
        name: 'fix',
        path: '~/code/steward/fix',
        parentID: 'a',
        plainWorktree: true,
        remoteCommand: 'orb -m dev-vm',
      }),
    ])

    rightClick(rowOf(sidebar, 'worktree'))
    pick('Settings…')
    const claude = getByLabel(document, 'Claude Command') as HTMLInputElement
    claude.value = 'claude --model opus'
    claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a1', settings: { claudeCommand: 'claude --model opus', remoteCommand: 'orb -m dev-vm' } })
    sidebar.dispose()
  })
})

// The command bar's "+" goes through these two — the same settings prompt and the same
// parse-state read the row's own Settings… item and the sidebar banner already use, so the bar
// invents no second notion of "unparseable".
describe('openSettingsForWorkspace and canMutateNow', () => {
  it('opens the same settings prompt as the row menu', async () => {
    const ws = workspace()
    const sidebar = await sidebarFor([ws])

    sidebar.openSettingsForWorkspace(ws)

    expect(settingsPrompt()).not.toBeNull()
    sidebar.dispose()
  })

  it('is true after a read that parses, false after one that does not', async () => {
    const sidebar = await sidebarFor([workspace()])
    expect(sidebar.canMutateNow).toBe(true)

    vi.stubGlobal('steward', {
      ...window.steward,
      workspaces: {
        ...window.steward.workspaces,
        read: () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' }),
      },
    })
    await sidebar.load()

    expect(sidebar.canMutateNow).toBe(false)
    sidebar.dispose()
  })
})

// One channel — main confirms and removes, so the renderer sends no `remove` mutation of
// its own and no worktree can join the cascade between the two calls.
describe('Remove from Steward…', () => {
  it('asks main to remove the row, and sends no mutation of its own', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Remove from Steward…')
    await tick()

    expect(spies.remove).toHaveBeenCalledWith('a')
    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })

  it('shows the banner when the removal fails', async () => {
    const sidebar = await sidebarFor([workspace()])
    spies.remove.mockResolvedValue({ outcome: 'failed', error: 'the config changed' })

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Remove from Steward…')
    await tick()

    expect(banner(sidebar)?.textContent).toContain('the config changed')
    sidebar.dispose()
  })
})

// Making an outside click commit the field left the suite green, so an abandoned edit wrote a
// half-typed name. Escape and a click inside the panel are `namePrompt.test.ts`'s.
describe('cancelling the name prompt', () => {
  it('writes nothing on an outside click, and closes', async () => {
    const sidebar = await sidebarFor([workspace()])
    rightClick(rowOf(sidebar, 'workspace'))
    pick('Rename…')
    namePromptField()!.value = 'half-typed'

    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))

    expect(spies.mutations).toEqual([])
    expect(namePrompt()).toBeNull()
    sidebar.dispose()
  })
})

describe('Copy Path', () => {
  it('copies the workspace path, not its name', async () => {
    const sidebar = await sidebarFor([workspace({ name: 'steward', path: '/code/steward' })])

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Copy Path')

    expect(spies.writeText).toHaveBeenCalledWith('/code/steward')
    sidebar.dispose()
  })

  it('survives a clipboard that refuses, rather than leaving the rejection unhandled', async () => {
    const sidebar = await sidebarFor([workspace()])
    const denied = new Error('denied')
    spies.writeText.mockRejectedValue(denied)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Copy Path')
    await tick()

    expect(warn.mock.calls).toEqual([['Could not copy to the clipboard', denied]])
    warn.mockRestore()
    sidebar.dispose()
  })
})

describe('the external-app openers', () => {
  it('sends the row’s own id, not its path or name, to each channel', async () => {
    const sidebar = await sidebarFor(
      [workspace({ id: 'a', name: 'steward' }), workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' })],
      ['a', 'a1'],
    )

    for (const label of ['Open on GitHub', 'Open in VS Code', 'Open in iTerm2']) {
      rightClick(rowOf(sidebar, 'workspace'))
      pick(label)
    }
    rightClick(rowOf(sidebar, 'worktree'))
    pick('GitHub ▸')
    pick('Open on GitHub')

    expect(spies.openOnGitHub.mock.calls).toEqual([['a'], ['a1']])
    expect(spies.openInVSCode).toHaveBeenCalledWith('a')
    expect(spies.openInITerm).toHaveBeenCalledWith('a')
    sidebar.dispose()
  })
})

// A write that did not land must not be silent: the banner is the only thing that reports it,
// since a refused write is a no-op and says nothing.
describe('a failed write', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  it('raises the banner with the write’s own error', async () => {
    const sidebar = await sidebarFor(fixture)
    spies.outcome = { outcome: 'failed', error: 'Could not write workspaces.json: boom' }

    // Any mutating menu item would do; Work Status is the shortest one that writes without first
    // opening a prompt. (It used to be Archive, which moved off the mutation path.)
    rightClick(rowOf(sidebar, 'worktree'))
    pick('Work Status ▸')
    pick('Waiting for CI')
    await tick()

    expect(banner(sidebar)?.textContent).toContain(
      'Could not write workspaces.json: boom',
    )
    sidebar.dispose()
  })
})

// One overlay at a time: `openRowMenu` closes whatever is open before it opens its own, and it is
// the only one of the four whose call can be observed.
describe('overlay bookkeeping', () => {
  const fixture = [workspace({ id: 'a', name: 'steward' }), workspace({ id: 'b', name: 'other' })]

  it('leaves one menu open when a second row is right-clicked', async () => {
    const sidebar = await sidebarFor(fixture)
    const [first, second] = rowsOf(sidebar, 'workspace')

    rightClick(first!)
    rightClick(second!)

    expect(queryAllByRole(document, 'menu')).toHaveLength(1)
    sidebar.dispose()
  })

  it('closes an open prompt when a row is right-clicked', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(rowOf(sidebar, 'workspace'))
    pick('Rename…')
    expect(namePrompt()).not.toBeNull()

    rightClick(rowsOf(sidebar, 'workspace')[1]!)

    expect(namePrompt()).toBeNull()
    sidebar.dispose()
  })
})

describe('the worktree row PR items', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  function pullRequest(overrides: Partial<WorktreePullRequest> = {}): WorktreePullRequest {
    return { number: 42, title: 't', url: 'https://github.com/o/steward/pull/42', headRefName: 'fix', state: 'OPEN', isDraft: false, author: null, ...overrides }
  }

  it('puts each PR item in its group when the worktree has a PR and a known branch', async () => {
    const sidebar = await sidebarFor(fixture, ['a1'], { a1: 'fix' }, { pullRequests: { a1: pullRequest() } })

    rightClick(rowOf(sidebar, 'worktree'))
    expect(menuEntries()).toEqual([
      'Open ▸',
      'Copy ▸',
      'GitHub ▸',
      '—',
      'State ▸',
      'Work Status ▸',
      '—',
      'Rename…',
      'Settings…',
      '—',
      'Archive',
    ])
    expect(submenuEntries(sidebar, 'Open ▸')).toEqual(['Open in VS Code', 'Reveal in Finder'])
    expect(submenuEntries(sidebar, 'Copy ▸')).toEqual(['Copy Path', 'Copy Branch Name'])
    expect(submenuEntries(sidebar, 'GitHub ▸')).toEqual(['Open Pull Request #42', 'Open on GitHub', 'Copy Pull Request Link', 'Sync PR State'])
    pick('Sync PR State')
    rightClick(rowOf(sidebar, 'worktree'))
    pick('GitHub ▸')
    pick('Open Pull Request #42')

    expect(spies.openPullRequest.mock.calls).toEqual([['a1']])
    expect(spies.recheckPullRequest.mock.calls).toEqual([['a1']])
    sidebar.dispose()
  })

  it('offers Sync PR State with a known branch and no PR, and the PR links with a PR and no known branch', async () => {
    const noPR = await sidebarFor(fixture, [], { a1: 'fix' })
    expect(submenuEntries(noPR, 'GitHub ▸')).toEqual(['Sync PR State'])
    noPR.dispose()

    const noBranch = await sidebarFor(fixture, [], {}, { pullRequests: { a1: pullRequest() } })
    expect(submenuEntries(noBranch, 'GitHub ▸')).toEqual(['Open Pull Request #42', 'Copy Pull Request Link'])
    noBranch.dispose()
  })

  it('names and copies the polled PR over the discovered one', async () => {
    const sidebar = await sidebarFor(fixture, [], {}, {
      pullRequests: { a1: pullRequest() },
      ciPolls: { a1: { pullRequest: pullRequest({ number: 43, url: 'https://github.com/upstream/steward/pull/43' }), ciStatus: null, reviews: [], reviewRequests: [], checkCounts: countChecks([]) } },
    })

    expect(submenuEntries(sidebar, 'GitHub ▸')[0]).toBe('Open Pull Request #43')
    pick('Copy Pull Request Link')

    expect(spies.writeText).toHaveBeenCalledWith('[steward#43](https://github.com/upstream/steward/pull/43)')
    sidebar.dispose()
  })
})

describe('On Hold', () => {
  const root = workspace()
  const worktree = (overrides: Partial<Workspace> = {}) => workspace({ id: 'a1', name: 'fix', parentID: 'a', ...overrides })

  it('toggles the mark on a worktree without stopping it, and is not on a workspace', async () => {
    runningIDs = ['a1']
    const sidebar = await sidebarFor([root, worktree()])
    rightClick(rowOf(sidebar, 'workspace'))
    expect(menuItem('Park')).not.toBeNull()
    expect(menuItem('On Hold')).toBeNull()

    rightClick(rowOf(sidebar, 'worktree'))
    pick('State ▸')
    expect(menuItem('On Hold')?.getAttribute('aria-checked')).not.toBe('true')
    pick('On Hold')
    expect(spies.mutations).toEqual([{ op: 'setOnHold', id: 'a1', onHold: true }])
    expect(spies.stop).not.toHaveBeenCalled()
    sidebar.dispose()
  })

  it('is checked on a worktree that is on hold, and clears the mark', async () => {
    const sidebar = await sidebarFor([root, worktree({ onHold: true })])
    getByText(sidebar.el, 'On Hold (1)').click()
    rightClick(rowOf(sidebar, 'worktree'))
    pick('State ▸')
    expect(menuItem('On Hold')?.getAttribute('aria-checked')).toBe('true')
    pick('On Hold')
    expect(spies.mutations).toEqual([{ op: 'setOnHold', id: 'a1', onHold: false }])
    sidebar.dispose()
  })
})
