import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { GitRepoIDStore } from '../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../src/renderer/sidebar.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'
import type { Mutation } from '../../src/shared/workspaceMutate.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

/**
 * The row context menus, driven through the real rows: a right-click on the element the sidebar
 * rendered, then a click on the element `openContextMenu` rendered. Nothing here calls a builder
 * directly, so a menu that is built correctly and wired to nothing still fails.
 */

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
    ...overrides,
  }
}

interface Spies {
  mutations: Mutation[]
  confirmRemove: Mock<(id: string) => Promise<boolean>>
  reveal: Mock<(workspaceID: string, filePath: string) => void>
}

let spies: Spies
const stores: GitRepoIDStore[] = []

function stubApi(read: () => Promise<Awaited<ReturnType<StewardXApi['workspaces']['read']>>>): StewardXApi {
  spies = {
    mutations: [],
    confirmRemove: vi.fn(() => Promise.resolve(false)),
    reveal: vi.fn(),
  }
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    workspaces: {
      read,
      gitRepos: () => Promise.resolve([]),
      mutate: (mutation: Mutation) => {
        spies.mutations.push(mutation)
        return Promise.resolve({ outcome: 'written' as const })
      },
      confirmRemove: (id: string) => spies.confirmRemove(id),
      onChanged: () => () => {},
    },
    uiState: {
      collapsedGroups: () => Promise.resolve([]),
      setCollapsedGroups: () => Promise.resolve(),
      splitRatio: () => Promise.resolve(0.5),
      setSplitRatio: () => Promise.resolve(),
      wordWrap: () => Promise.resolve(false),
      setWordWrap: () => Promise.resolve(),
      fileTreeVisible: () => Promise.resolve(true),
      columnRatios: () => Promise.resolve(null),
      setColumnRatios: () => {},
      openFiles: () => Promise.resolve(null),
      setOpenFiles: () => {},
    },
    menu: { on: () => () => {} },
    terminals: {
      open: () => Promise.resolve(),
      attach: () => Promise.resolve({ buffered: '', alive: false }),
      detach: () => {},
      write: () => {},
      writeBinary: () => {},
      resize: () => {},
      restart: () => Promise.resolve(true),
      setForeground: () => {},
      onData: () => () => {},
      onExit: () => () => {},
      onState: () => () => {},
    },
    files: {
      list: () => Promise.resolve({ kind: 'ok', entries: [] }),
      read: () => Promise.resolve({ kind: 'denied' }),
      pathKind: () => Promise.resolve('missing'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
      watch: () => {},
      unwatch: () => {},
      reveal: (workspaceID: string, filePath: string) => spies.reveal(workspaceID, filePath),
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
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
  }
}

async function sidebarFor(workspaces: Workspace[]): Promise<SidebarView> {
  vi.stubGlobal('stewardx', stubApi(() => Promise.resolve({ ok: true as const, workspaces })))
  const store = new GitRepoIDStore()
  stores.push(store)
  const sidebar = new SidebarView(() => {}, store)
  document.body.append(sidebar.el)
  await sidebar.ready
  return sidebar
}

function rightClick(row: Element): void {
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }))
}

/** The open menu's entries in order, a separator rendering as `—`. */
function menuEntries(): string[] {
  const menu = document.querySelector('.file-tree-menu')
  if (menu === null) return []
  return [...menu.children].map((child) =>
    child.getAttribute('role') === 'separator' ? '—' : (child.textContent ?? ''),
  )
}

function pick(label: string): void {
  const item = [...document.querySelectorAll('.file-tree-menu__item')].find(
    (candidate) => candidate.textContent === label,
  )
  expect(item, `expected a "${label}" item in the open menu`).toBeDefined()
  item!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 30, clientY: 30 }))
}

function typeIntoPrompt(value: string): void {
  const field = document.querySelector('.name-prompt__field') as HTMLInputElement | null
  expect(field, 'expected the name prompt to be open').not.toBeNull()
  field!.value = value
  field!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
}

afterEach(() => {
  for (const store of stores) store.dispose()
  stores.length = 0
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

describe('the workspace row menu', () => {
  it('has exactly the ported items, in order', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)

    expect(menuEntries()).toEqual([
      'Rename…',
      'Group ▸',
      '—',
      'Copy Path',
      'Reveal in Finder',
      '—',
      'Remove from StewardX…',
    ])
    sidebar.dispose()
  })

  it('reveals the workspace’s own folder', async () => {
    const sidebar = await sidebarFor([workspace({ path: '/code/steward' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Reveal in Finder')

    expect(spies.reveal).toHaveBeenCalledWith('a', '/code/steward')
    sidebar.dispose()
  })
})

describe('the worktree row menu', () => {
  const fixture = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  it('has exactly the ported items, with no Remove and no Group', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries()).toEqual(['Copy Path', 'Reveal in Finder', '—', 'Rename…', '—', 'Archive'])
    expect(menuEntries()).not.toContain('Remove from StewardX…')
    expect(menuEntries()).not.toContain('Group ▸')
    sidebar.dispose()
  })

  it('archives the worktree, which the workspace row cannot do', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    expect(menuEntries()).toContain('Archive')
    pick('Archive')

    expect(spies.mutations).toEqual([{ op: 'archive', id: 'a1' }])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    expect(menuEntries()).not.toContain('Archive')
    sidebar.dispose()
  })
})

// P5-R19: the same condition that raises the banner hides every mutating item — absent, not
// disabled, as Steward omits them while `canMutate` is false. The rows the previous good read left
// behind stay on screen, so both menus are still reachable.
describe('a failed read', () => {
  async function failNextRead(sidebar: SidebarView): Promise<void> {
    vi.stubGlobal('stewardx', {
      ...window.stewardx,
      workspaces: {
        ...window.stewardx.workspaces,
        read: () => Promise.resolve({ ok: false as const, error: 'Could not read workspaces.json: boom' }),
      },
    })
    await sidebar.load()
  }

  it('leaves the workspace menu with the read-only items alone', async () => {
    const sidebar = await sidebarFor([workspace()])
    await failNextRead(sidebar)
    expect(sidebar.el.querySelector('.sidebar-banner')).not.toBeNull()

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)

    expect(menuEntries()).toEqual(['Copy Path', 'Reveal in Finder'])
    sidebar.dispose()
  })

  it('leaves the worktree menu with the read-only items alone', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    ])
    await failNextRead(sidebar)

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries()).toEqual(['Copy Path', 'Reveal in Finder'])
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
    const row = [...sidebar.el.querySelectorAll('.sidebar-row--workspace')].find(
      (candidate) => candidate.querySelector('.sidebar-name')?.textContent === name,
    )!
    rightClick(row)
    pick('Group ▸')
  }

  it('lists the groups in display order and marks the current one', async () => {
    const sidebar = await sidebarFor(fixture)

    openGroupMenuFor(sidebar, 'steward')

    expect(menuEntries()).toEqual(['Personal', 'Work', '—', 'None', '—', 'New Group…'])
    const checked = [...document.querySelectorAll('.file-tree-menu__item')]
      .filter((item) => item.getAttribute('aria-checked') === 'true')
      .map((item) => item.textContent)
    expect(checked).toEqual(['Work'])
    sidebar.dispose()
  })

  it('sends a null group for None', async () => {
    const sidebar = await sidebarFor(fixture)

    openGroupMenuFor(sidebar, 'steward')
    pick('None')

    expect(spies.mutations).toEqual([{ op: 'setGroup', id: 'a', group: null }])
    sidebar.dispose()
  })

  it('sends the picked name for an existing group', async () => {
    const sidebar = await sidebarFor(fixture)

    openGroupMenuFor(sidebar, 'steward')
    pick('Personal')

    expect(spies.mutations).toEqual([{ op: 'setGroup', id: 'a', group: 'Personal' }])
    sidebar.dispose()
  })

  it('sends nothing when New Group… is given only whitespace', async () => {
    const sidebar = await sidebarFor(fixture)

    openGroupMenuFor(sidebar, 'steward')
    pick('New Group…')
    typeIntoPrompt('   ')

    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })

  // A group is a name on its members, so there is nothing to collide with: typing an existing name
  // joins that group.
  it('joins an existing group when New Group… is given its name', async () => {
    const sidebar = await sidebarFor(fixture)

    openGroupMenuFor(sidebar, 'steward')
    pick('New Group…')
    typeIntoPrompt('Personal')

    expect(spies.mutations).toEqual([{ op: 'setGroup', id: 'a', group: 'Personal' }])
    sidebar.dispose()
  })
})

describe('Rename…', () => {
  it('sends the trimmed name', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Rename…')
    typeIntoPrompt('  renamed  ')

    expect(spies.mutations).toEqual([{ op: 'rename', id: 'a', name: 'renamed' }])
    sidebar.dispose()
  })

  it('sends nothing for the same name or for whitespace', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Rename…')
    // The prompt is seeded with the current name, so committing it unchanged is one Return away.
    expect((document.querySelector('.name-prompt__field') as HTMLInputElement).value).toBe('steward')
    typeIntoPrompt('steward')

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Rename…')
    typeIntoPrompt('   ')

    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })
})

describe('Remove from StewardX…', () => {
  it('sends nothing when the confirmation is cancelled', async () => {
    const sidebar = await sidebarFor([workspace()])
    spies.confirmRemove.mockResolvedValue(false)

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Remove from StewardX…')
    await tick()

    expect(spies.confirmRemove).toHaveBeenCalledWith('a')
    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })

  it('sends the removal once the confirmation is accepted', async () => {
    const sidebar = await sidebarFor([workspace()])
    spies.confirmRemove.mockResolvedValue(true)

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Remove from StewardX…')
    await tick()

    expect(spies.mutations).toEqual([{ op: 'remove', ids: ['a'] }])
    sidebar.dispose()
  })
})
