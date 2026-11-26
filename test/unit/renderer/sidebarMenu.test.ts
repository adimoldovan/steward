import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { BranchMap } from '../../../src/shared/worktreeBranches.ts'
import { countChecks, type CIPollMap, type ViewerLoginMap } from '../../../src/shared/worktreeCIStatus.ts'
import type { PullRequestMap, WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'
import type { Mutation, MutateOutcome } from '../../../src/shared/workspaceMutate.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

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
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read,
      gitRepos: () => Promise.resolve([...gitRepoIDs]),
      logos: () => Promise.resolve({}),
      branches: () => Promise.resolve(branches),
      onBranchesChanged: () => () => {},
      pullRequests: () => Promise.resolve(maps.pullRequests ?? {}),
      onPullRequestsChanged: () => () => {},
      ciPolls: () => Promise.resolve(maps.ciPolls ?? {}),
      onCIPollsChanged: () => () => {},
      viewerLogins: () => Promise.resolve(maps.viewerLogins ?? {}),
      onViewerLoginsChanged: () => () => {},
      recheckPullRequest: (id: string) => spies.recheckPullRequest(id),
      activated: () => {},
      add: () => {},
      onAutoPullChanged: () => () => {},
      mutate: (mutation: Mutation) => {
        spies.mutations.push(mutation)
        return Promise.resolve(spies.outcome)
      },
      remove: (id: string) => spies.remove(id),
      onEvicted: () => () => {},
      onSelect: () => () => {},
      onChanged: () => () => {},
    },
    worktrees: {
      create: () => Promise.resolve(null),
      quickCreate: () => Promise.resolve(null),
      rename: (id: string, newName: string) => spies.rename(id, newName),
      usedNames: () => Promise.resolve([]),
      existing: () => Promise.resolve({ type: 'unavailable', message: '' }),
      archive: (id: string) => spies.archive(id),
      commitArchive: () => Promise.resolve(null),
      delete: () => Promise.resolve(null),
      advanceDirtyArchive: () => {},
      dismissError: () => {},
      onStateChanged: () => () => {},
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
      defaultClaudeCommand: () => Promise.resolve('sv claude'),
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
      stop: (workspaceID: string) => spies.stop(workspaceID),
      onData: () => () => {},
      onExit: () => () => {},
      state: () => Promise.resolve({ running: [...runningIDs], attention: [], working: [], done: [], messages: {} }),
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
      log: () => Promise.resolve({ commits: [], hasMore: false, upstream: null, base: null }),
      commitFiles: () => Promise.resolve(null),
      commitDiff: () => Promise.resolve({ kind: 'empty' as const }),
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
    browser: { routePullRequestLinks: () => {} },
    external: {
      openInVSCode: (workspaceID: string) => spies.openInVSCode(workspaceID),
      openInITerm: (workspaceID: string) => spies.openInITerm(workspaceID),
      openOnGitHub: (workspaceID: string) => spies.openOnGitHub(workspaceID),
      openPullRequest: (workspaceID: string) => spies.openPullRequest(workspaceID),
      openURL: () => {},
      openPreviewLink: () => {},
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
  runningIDs = []
})

describe('the workspace row menu', () => {
  it('has exactly the ported items, in order', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)

    expect(menuEntries()).toEqual([
      'Set to Idle',
      'Park',
      '—',
      'Rename…',
      'Group ▸',
      'Work Status ▸',
      'Settings…',
      '—',
      'Open in VS Code',
      'Open in iTerm2',
      '—',
      'Copy Path',
      'Reveal in Finder',
      '—',
      'Remove from Steward…',
    ])
    sidebar.dispose()
  })

  it('adds Open on GitHub ahead of Open in VS Code when the row is a git repo', async () => {
    const sidebar = await sidebarFor([workspace()], ['a'])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)

    expect(menuEntries()).toEqual([
      'Set to Idle',
      'Park',
      '—',
      'Rename…',
      'Group ▸',
      'Work Status ▸',
      'Settings…',
      '—',
      'Open on GitHub',
      'Open in VS Code',
      'Open in iTerm2',
      '—',
      'Copy Path',
      'Reveal in Finder',
      '—',
      'Remove from Steward…',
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

describe('Park', () => {
  it('stops the workspace and writes parked, and a parked row offers Unpark, which only writes', async () => {
    runningIDs = ['a']
    const sidebar = await sidebarFor([workspace()])
    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Park')
    expect(spies.stop).toHaveBeenCalledWith('a')
    expect(spies.mutations).toEqual([{ op: 'setParked', id: 'a', parked: true }])
    sidebar.dispose()

    spies.stop.mockClear()
    spies.mutations.length = 0
    const parked = await sidebarFor([workspace({ parked: true })])
    rightClick(parked.el.querySelector('.sidebar-row--workspace')!)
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
    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    const item = [...document.querySelectorAll('.file-tree-menu__item')].find((candidate) => candidate.textContent === 'Unpark')
    expect(item?.classList.contains('file-tree-menu__item--disabled')).toBe(true)
    pick('Unpark')
    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })
})

describe('Set to Idle', () => {
  function item(): Element | undefined {
    return [...document.querySelectorAll('.file-tree-menu__item')].find((candidate) => candidate.textContent === 'Set to Idle')
  }

  it('stops the running workspace by its id', async () => {
    runningIDs = ['a']
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    expect(item()?.classList.contains('file-tree-menu__item--disabled')).toBe(false)
    pick('Set to Idle')

    expect(spies.stop).toHaveBeenCalledWith('a')
    sidebar.dispose()
  })

  it('stops a running worktree by its own id', async () => {
    runningIDs = ['a1']
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    ])

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Set to Idle')

    expect(spies.stop).toHaveBeenCalledWith('a1')
    sidebar.dispose()
  })

  it('is disabled, and stops nothing, for a workspace that is not running', async () => {
    runningIDs = ['other']
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    expect(item()?.classList.contains('file-tree-menu__item--disabled')).toBe(true)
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

  it('has exactly the ported items, with no Remove and no Group', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries()).toEqual([
      'Set to Idle',
      'Park',
      '—',
      'Open in VS Code',
      'Open in iTerm2',
      '—',
      'Copy Path',
      'Reveal in Finder',
      '—',
      'Rename…',
      'Work Status ▸',
      'Settings…',
      '—',
      'Archive',
    ])
    expect(menuEntries()).not.toContain('Remove from Steward…')
    expect(menuEntries()).not.toContain('Group ▸')
    expect(menuEntries()).not.toContain('Open on GitHub')
    sidebar.dispose()
  })

  it('offers Open on GitHub too when the worktree resolves as its own git repo', async () => {
    const sidebar = await sidebarFor(fixture, ['a1'])

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries()).toEqual([
      'Set to Idle',
      'Park',
      '—',
      'Open on GitHub',
      'Open in VS Code',
      'Open in iTerm2',
      '—',
      'Copy Path',
      'Reveal in Finder',
      '—',
      'Rename…',
      'Work Status ▸',
      'Settings…',
      '—',
      'Archive',
    ])
    sidebar.dispose()
  })

  // Through `worktrees.archive`, never the bare `{ op: 'archive' }` config write. That
  // write skipped the dirty check and its confirmation, and left the session running.
  it('archives the worktree through the flows, which the workspace row cannot do', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    expect(menuEntries()).toContain('Archive')
    pick('Archive')
    await tick()

    expect(spies.archive.mock.calls).toEqual([['a1']])
    expect(spies.mutations).toEqual([])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    expect(menuEntries()).not.toContain('Archive')
    sidebar.dispose()
  })

  // The refusal convention: a click that finds nothing to act on is never silent. A stale
  // row or an unreadable config archives nothing, and without this the menu item would look like it
  // had worked.
  it('shows the channel’s refusal rather than archiving nothing in silence', async () => {
    const sidebar = await sidebarFor(fixture)
    spies.archive.mockResolvedValue("Can't archive the worktree: unknown workspace.")

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Archive')
    await tick()

    expect(document.querySelector('.viewer-alert__message')?.textContent).toBe(
      "Can't archive the worktree: unknown workspace.",
    )
    sidebar.dispose()
  })
})

// A worktree row's own "Rename…" routes by whether a branch is known — the branch-rename
// sheet for a git-backed worktree with a known branch, otherwise the plain workspace-name prompt
// unchanged. The workspace row's own "Rename…" (tested above) never routes to the branch sheet.
describe('worktree row Rename…', () => {
  const gitBacked = [
    workspace({ id: 'a', name: 'steward' }),
    workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
  ]

  it('opens the branch-rename sheet for a git-backed worktree with a known branch', async () => {
    const sidebar = await sidebarFor(gitBacked, [], { a1: 'fix-thing' })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Rename…')

    expect(document.querySelector('.rename-branch-sheet__panel')).not.toBeNull()
    expect(document.querySelector('.name-prompt')).toBeNull()
    expect((document.querySelector('.rename-branch-sheet__field') as HTMLInputElement).value).toBe('fix-thing')
    sidebar.dispose()
  })

  it('falls back to the workspace-name prompt when the branch is not yet known', async () => {
    const sidebar = await sidebarFor(gitBacked, [], {})

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Rename…')

    expect(document.querySelector('.rename-branch-sheet__panel')).toBeNull()
    expect(document.querySelector('.name-prompt')).not.toBeNull()
    sidebar.dispose()
  })

  it('falls back to the workspace-name prompt for a plain worktree, even with a branch cached under its id', async () => {
    const plain = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'scratch', path: '~/code/steward', parentID: 'a', plainWorktree: true }),
    ]
    // A branch entry under `a1` here would only exist by a hand-edited config naming a shared-folder
    // plain worktree `plainWorktree: true` — the guard must hold even then.
    const sidebar = await sidebarFor(plain, [], { a1: 'fix-thing' })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Rename…')

    expect(document.querySelector('.rename-branch-sheet__panel')).toBeNull()
    expect(document.querySelector('.name-prompt')).not.toBeNull()
    sidebar.dispose()
  })

  it('seeds the field from the branch cache, calls worktrees.rename with the trimmed name, and shows a refusal', async () => {
    const sidebar = await sidebarFor(gitBacked, [], { a1: 'fix-thing' })
    spies.renameAnswer = "Can't rename the branch: a sibling already uses that name."

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Rename…')
    const field = document.querySelector('.rename-branch-sheet__field') as HTMLInputElement
    field.value = '  renamed-thing  '
    field.dispatchEvent(new Event('input', { bubbles: true }))
    const confirm = document.querySelector('.rename-branch-sheet__confirm') as HTMLButtonElement
    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()

    expect(spies.rename).toHaveBeenCalledWith('a1', 'renamed-thing')
    expect(document.querySelector('.viewer-alert__message')?.textContent).toBe(spies.renameAnswer)
    sidebar.dispose()
  })

  it('disables Rename for an empty, invalid, unchanged, or taken name', async () => {
    const withSibling = [
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
      workspace({ id: 'a2', name: 'other', path: '~/code/steward/other', parentID: 'a' }),
    ]
    const sidebar = await sidebarFor(withSibling, [], { a1: 'fix-thing', a2: 'other-branch' })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Rename…')
    const field = document.querySelector('.rename-branch-sheet__field') as HTMLInputElement
    const confirm = document.querySelector('.rename-branch-sheet__confirm') as HTMLButtonElement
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

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Rename…')
    const field = document.querySelector('.rename-branch-sheet__field') as HTMLInputElement

    field.value = 'fix-thing'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(spies.rename).not.toHaveBeenCalled()
    expect(document.querySelector('.rename-branch-sheet__panel')).not.toBeNull()

    field.value = 'has spaces'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(spies.rename).not.toHaveBeenCalled()

    field.value = 'renamed-thing'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.rename).toHaveBeenCalledWith('a1', 'renamed-thing')
    expect(document.querySelector('.rename-branch-sheet__panel')).toBeNull()
    sidebar.dispose()
  })
})

// The same condition that raises the banner hides every mutating item — absent, not
// disabled. The rows the previous good read left
// behind stay on screen, so both menus are still reachable.
describe('a failed read', () => {
  async function failNextRead(sidebar: SidebarView): Promise<void> {
    vi.stubGlobal('steward', {
      ...window.steward,
      workspaces: {
        ...window.steward.workspaces,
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

    expect(menuEntries()).toEqual(['Set to Idle', '—', 'Open in VS Code', 'Open in iTerm2', '—', 'Copy Path', 'Reveal in Finder'])
    sidebar.dispose()
  })

  it('leaves the worktree menu with the read-only items alone', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    ])
    await failNextRead(sidebar)

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries()).toEqual(['Set to Idle', '—', 'Open in VS Code', 'Open in iTerm2', '—', 'Copy Path', 'Reveal in Finder'])
    sidebar.dispose()
  })

  // Every fixture above has an empty git-repo set, so `Open on GitHub`'s absence there is
  // explained by "not a git repo" as much as by "not read-only" — nothing tells the two reasons
  // apart. MUTATION: gating `externalAppEntries` on `isGitRepo && canMutate` (instead of
  // `isGitRepo` alone) leaves every fixture above green; only a failed read on a *git* row catches it.
  it('still offers Open on GitHub — a read-only item — on a git-repo row after a failed read', async () => {
    const sidebar = await sidebarFor([workspace()], ['a'])
    await failNextRead(sidebar)

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)

    expect(menuEntries()).toEqual([
      'Set to Idle',
      '—',
      'Open on GitHub',
      'Open in VS Code',
      'Open in iTerm2',
      '—',
      'Copy Path',
      'Reveal in Finder',
    ])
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

  // The stored spelling is not the resolved one: `group` is normalized on the way in and on the way
  // out, so the mark has to be compared against `resolvedGroup(workspace)`, not the raw field.
  it('marks the current group even when the stored name is padded', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'p', name: 'personal-thing', group: 'Personal' }),
      workspace({ id: 'a', name: 'steward', group: '  Work  ' }),
    ])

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

describe('the Work Status submenu', () => {
  it('lists every status plus None, marking the current one', async () => {
    const sidebar = await sidebarFor([workspace({ workStatus: 'waitingForCI' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Work Status ▸')

    expect(menuEntries()).toEqual([
      'Waiting for Author Reply',
      'Waiting for CI',
      'Waiting for Review',
      'Work on It Later',
      '—',
      'None',
    ])
    const checked = [...document.querySelectorAll('.file-tree-menu__item')]
      .filter((item) => item.getAttribute('aria-checked') === 'true')
      .map((item) => item.textContent)
    expect(checked).toEqual(['Waiting for CI'])
    sidebar.dispose()
  })

  // MUTATION 6: dropping `checked: workspace.workStatus === status` (always false, or always
  // undefined) leaves every item unchecked — this reddens, since None is the one that should be.
  it('marks None when there is no status', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Work Status ▸')

    const checked = [...document.querySelectorAll('.file-tree-menu__item')]
      .filter((item) => item.getAttribute('aria-checked') === 'true')
      .map((item) => item.textContent)
    expect(checked).toEqual(['None'])
    sidebar.dispose()
  })

  it('sends setWorkStatus for the picked status', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Work Status ▸')
    pick('Waiting for CI')

    expect(spies.mutations).toEqual([{ op: 'setWorkStatus', id: 'a', status: 'waitingForCI' }])
    sidebar.dispose()
  })

  it('sends null for None, clearing the status', async () => {
    const sidebar = await sidebarFor([workspace({ workStatus: 'workOnItLater' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Work Status ▸')
    pick('None')

    expect(spies.mutations).toEqual([{ op: 'setWorkStatus', id: 'a', status: null }])
    sidebar.dispose()
  })

  it('is offered on a worktree row too', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
    ])

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Work Status ▸')
    pick('Waiting for Author Reply')

    expect(spies.mutations).toEqual([{ op: 'setWorkStatus', id: 'a1', status: 'waitingForAuthorReply' }])
    sidebar.dispose()
  })
})

describe('Settings…', () => {
  function fields(): { claude: HTMLInputElement; remote: HTMLInputElement } {
    const claude = document.querySelector('.settings-prompt__field--claude') as HTMLInputElement | null
    const remote = document.querySelector('.settings-prompt__field--remote') as HTMLInputElement | null
    expect(claude, 'expected the settings prompt to be open').not.toBeNull()
    expect(remote, 'expected the settings prompt to be open').not.toBeNull()
    return { claude: claude!, remote: remote! }
  }

  it('seeds both fields from the current values, blank when null', async () => {
    const sidebar = await sidebarFor([workspace({ claudeCommand: 'claude --model opus', remoteCommand: null })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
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
    const rows = sidebar.el.querySelectorAll('.sidebar-row--workspace')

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
  it('trims both fields and collapses blank to null before mutating', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    const { claude, remote } = fields()
    claude.value = '  claude --model opus  '
    remote.value = '   '
    claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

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

  it('sends both resolved fields from a Return in either field', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    const { claude, remote } = fields()
    claude.value = 'claude --model opus'
    remote.value = 'orb -m dev-vm'
    remote.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations).toEqual([
      {
        op: 'setWorkspaceSettings',
        id: 'a',
        settings: { claudeCommand: 'claude --model opus', remoteCommand: 'orb -m dev-vm', ghCommand: null, browserURL: null, archiveCommand: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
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

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    const { claude } = fields()
    claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations).toContainEqual({ op: 'setCommands', id: 'a', commands })
    sidebar.dispose()
  })

  it('seeds the pull requests filter from the legacy toggle and sends the picked one', async () => {
    const sidebar = await sidebarFor([workspace({ pullRequestsEnabled: false })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    expect((document.querySelector('.settings-prompt__pull-requests--noPullRequests') as HTMLInputElement).checked).toBe(true)
    ;(document.querySelector('.settings-prompt__pull-requests--all') as HTMLInputElement).click()
    fields().claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a', settings: { pullRequestsFilter: 'all' } })
    sidebar.dispose()
  })

  it('seeds the issue settings and sends them resolved, the board ID trimmed', async () => {
    const sidebar = await sidebarFor([workspace({ issuesEnabled: false, issueSource: 'fizzy', fizzyBoardID: 'b1' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    const issues = document.querySelector('.settings-prompt__issues') as HTMLInputElement
    const board = document.querySelector('.settings-prompt__field--board') as HTMLInputElement
    expect(issues.checked).toBe(false)
    expect((document.querySelector('.settings-prompt__source--fizzy') as HTMLInputElement).checked).toBe(true)
    expect(board.value).toBe('b1')
    issues.click()
    board.value = '  b2  '
    fields().claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toEqual({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: {
        claudeCommand: null,
        remoteCommand: null,
        ghCommand: null,
        browserURL: null,
        archiveCommand: null,
        autoPullOnActivate: true,
        issuesEnabled: true,
        issueSource: 'fizzy',
        fizzyBoardID: 'b2',
        pullRequestsFilter: 'mine',
      },
    })
    sidebar.dispose()
  })

  function ghField(): HTMLInputElement {
    const gh = document.querySelector('.settings-prompt__field--gh') as HTMLInputElement | null
    expect(gh, 'expected the gh command field').not.toBeNull()
    return gh!
  }

  it('seeds the Default URL field and sends it trimmed', async () => {
    const sidebar = await sidebarFor([workspace({ browserURL: ' http://localhost:3000 ' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    const field = document.querySelector('.settings-prompt__field--browser') as HTMLInputElement
    expect(field.value).toBe(' http://localhost:3000 ')
    field.value = '  localhost:5173  '
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a', settings: { browserURL: 'localhost:5173' } })
    sidebar.dispose()
  })

  it('sends a blanked Default URL as null', async () => {
    const sidebar = await sidebarFor([workspace({ browserURL: 'http://localhost:3000' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    const field = document.querySelector('.settings-prompt__field--browser') as HTMLInputElement
    field.value = '   '
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a', settings: { browserURL: null } })
    sidebar.dispose()
  })

  it('seeds the gh command field with the stored value, and a gh placeholder', async () => {
    const sidebar = await sidebarFor([workspace({ ghCommand: '  ghe ' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')

    expect(ghField().value).toBe('  ghe ')
    expect(ghField().placeholder).toBe('gh')
    sidebar.dispose()
  })

  it('sends the gh command trimmed', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    ghField().value = '  ghe  '
    ghField().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a', settings: { ghCommand: 'ghe' } })
    sidebar.dispose()
  })

  it('seeds the archive command and sends it trimmed, a blanked one as null', async () => {
    const sidebar = await sidebarFor([workspace({ archiveCommand: 'npx wp-env stop' })])
    const archiveField = (): HTMLInputElement => document.querySelector('.settings-prompt__field--archive') as HTMLInputElement

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    expect(archiveField().value).toBe('npx wp-env stop')
    archiveField().value = '  docker compose down  '
    archiveField().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    archiveField().value = '   '
    archiveField().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    const settings = spies.mutations.filter((m) => m.op === 'setWorkspaceSettings')
    expect(settings[0]).toMatchObject({ settings: { archiveCommand: 'docker compose down' } })
    expect(settings[1]).toMatchObject({ settings: { archiveCommand: null } })
    sidebar.dispose()
  })

  it('sends a blanked gh command as null', async () => {
    const sidebar = await sidebarFor([workspace({ ghCommand: 'ghe' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    ghField().value = '   '
    ghField().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations[0]).toMatchObject({ op: 'setWorkspaceSettings', id: 'a', settings: { ghCommand: null } })
    sidebar.dispose()
  })

  it('offers the gh command field on a plain worktree, where the remote field is hidden', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'notes' }),
      workspace({ id: 'a1', name: 'side', parentID: 'a', plainWorktree: true }),
    ])

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Settings…')

    expect(document.querySelector('.settings-prompt__field--remote')).toBeNull()
    expect(ghField()).not.toBeNull()
    sidebar.dispose()
  })

  it('writes nothing on Escape, and closes', async () => {
    const sidebar = await sidebarFor([workspace()])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Settings…')
    const { claude } = fields()
    claude.value = 'half-typed'
    claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(spies.mutations).toEqual([])
    expect(document.querySelector('.settings-prompt')).toBeNull()
    sidebar.dispose()
  })

  it('is offered on a worktree row too, remote field included for a git-backed worktree', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a', plainWorktree: false }),
    ])

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Settings…')

    expect(document.querySelector('.settings-prompt')).not.toBeNull()
    expect(document.querySelector('.settings-prompt__field--remote')).not.toBeNull()
    sidebar.dispose()
  })

  // IMPORTANT 4: a plain worktree shares its parent's folder and depends on Claude
  // session pinning, which a remote prefix breaks — `workspaceMutations.ts`'s cascade already skips
  // plain worktrees on a *set* for the same reason. The sheet must not offer a way around that guard.
  it('hides the remote-command field on a plain worktree row, keeping the claude-command field', async () => {
    const sidebar = await sidebarFor([
      workspace({ id: 'a', name: 'steward' }),
      workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a', plainWorktree: true }),
    ])

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Settings…')

    expect(document.querySelector('.settings-prompt__field--claude')).not.toBeNull()
    expect(document.querySelector('.settings-prompt__field--remote')).toBeNull()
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

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Settings…')
    const claude = document.querySelector('.settings-prompt__field--claude') as HTMLInputElement
    claude.value = 'claude --model opus'
    claude.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))

    expect(spies.mutations).toEqual([
      {
        op: 'setWorkspaceSettings',
        id: 'a1',
        settings: { claudeCommand: 'claude --model opus', remoteCommand: 'orb -m dev-vm', ghCommand: null, browserURL: null, archiveCommand: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
      },
      { op: 'setCommands', id: 'a1', commands: [] },
    ])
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

    expect(document.querySelector('.settings-prompt')).not.toBeNull()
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

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Remove from Steward…')
    await tick()

    expect(spies.remove).toHaveBeenCalledWith('a')
    expect(spies.mutations).toEqual([])
    sidebar.dispose()
  })

  it('shows the banner when the removal fails', async () => {
    const sidebar = await sidebarFor([workspace()])
    spies.remove.mockResolvedValue({ outcome: 'failed', error: 'the config changed' })

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Remove from Steward…')
    await tick()

    expect(sidebar.el.querySelector('.sidebar-banner')?.textContent).toContain('the config changed')
    sidebar.dispose()
  })
})

// The prompt has three behaviours and only Return was held: making Escape or an
// outside click commit the field left the whole suite green, so an abandoned edit wrote a
// half-typed name.
describe('cancelling the name prompt', () => {
  async function openRenamePrompt(): Promise<SidebarView> {
    const sidebar = await sidebarFor([workspace()])
    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Rename…')
    const field = document.querySelector('.name-prompt__field') as HTMLInputElement
    field.value = 'half-typed'
    return sidebar
  }

  it('writes nothing on Escape, and closes', async () => {
    const sidebar = await openRenamePrompt()

    document
      .querySelector('.name-prompt__field')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(spies.mutations).toEqual([])
    expect(document.querySelector('.name-prompt')).toBeNull()
    sidebar.dispose()
  })

  it('writes nothing on an outside click, and closes', async () => {
    const sidebar = await openRenamePrompt()

    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))

    expect(spies.mutations).toEqual([])
    expect(document.querySelector('.name-prompt')).toBeNull()
    sidebar.dispose()
  })

  it('keeps the prompt open for a mousedown inside it', async () => {
    const sidebar = await openRenamePrompt()

    document.querySelector('.name-prompt__field')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))

    expect(document.querySelector('.name-prompt')).not.toBeNull()
    sidebar.dispose()
  })
})

describe('Copy Path', () => {
  it('copies the workspace path, not its name', async () => {
    const sidebar = await sidebarFor([workspace({ name: 'steward', path: '/code/steward' })])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Copy Path')

    expect(spies.writeText).toHaveBeenCalledWith('/code/steward')
    sidebar.dispose()
  })

  it('survives a clipboard that refuses, rather than leaving the rejection unhandled', async () => {
    const sidebar = await sidebarFor([workspace()])
    spies.writeText.mockRejectedValue(new Error('denied'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Copy Path')
    await tick()

    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    sidebar.dispose()
  })
})

describe('the external-app openers', () => {
  it('sends the workspace id, not its path or name, to each channel', async () => {
    const sidebar = await sidebarFor([workspace({ id: 'a', name: 'steward' })], ['a'])

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Open on GitHub')
    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Open in VS Code')
    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Open in iTerm2')

    expect(spies.openOnGitHub).toHaveBeenCalledWith('a')
    expect(spies.openInVSCode).toHaveBeenCalledWith('a')
    expect(spies.openInITerm).toHaveBeenCalledWith('a')
    sidebar.dispose()
  })

  it('offers the same three on a worktree row, addressed by the worktree’s own id', async () => {
    const sidebar = await sidebarFor(
      [
        workspace({ id: 'a', name: 'steward' }),
        workspace({ id: 'a1', name: 'fix', path: '~/code/steward/fix', parentID: 'a' }),
      ],
      ['a1'],
    )

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Open on GitHub')

    expect(spies.openOnGitHub).toHaveBeenCalledWith('a1')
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
    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Work Status ▸')
    pick('Waiting for CI')
    await tick()

    expect(sidebar.el.querySelector('.sidebar-banner')?.textContent).toContain(
      'Could not write workspaces.json: boom',
    )
    sidebar.dispose()
  })

  it('says nothing for a refused write, which changed nothing by design', async () => {
    const sidebar = await sidebarFor(fixture)
    spies.outcome = { outcome: 'refused' }

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Archive')
    await tick()

    expect(sidebar.el.querySelector('.sidebar-banner')).toBeNull()
    sidebar.dispose()
  })
})

// The `{ ok: false }` path is covered above; this is the other half of the same field — the IPC
// call itself rejecting, which `load()`'s catch branch handles.
describe('a rejected read', () => {
  it('leaves the row menu with the read-only items alone', async () => {
    const sidebar = await sidebarFor([workspace()])
    vi.stubGlobal('steward', {
      ...window.steward,
      workspaces: {
        ...window.steward.workspaces,
        read: () => Promise.reject(new Error('workspaces:read is not registered')),
      },
    })
    await sidebar.load()

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)

    expect(menuEntries()).toEqual(['Set to Idle', '—', 'Open in VS Code', 'Open in iTerm2', '—', 'Copy Path', 'Reveal in Finder'])
    sidebar.dispose()
  })
})

// One overlay at a time: `openRowMenu` closes whatever is open before it opens its own, and it is
// the only one of the four whose call can be observed.
describe('overlay bookkeeping', () => {
  const fixture = [workspace({ id: 'a', name: 'steward' }), workspace({ id: 'b', name: 'other' })]

  it('leaves one menu open when a second row is right-clicked', async () => {
    const sidebar = await sidebarFor(fixture)
    const [first, second] = [...sidebar.el.querySelectorAll('.sidebar-row--workspace')]

    rightClick(first!)
    rightClick(second!)

    expect(document.querySelectorAll('.file-tree-menu')).toHaveLength(1)
    sidebar.dispose()
  })

  it('closes an open prompt when a row is right-clicked', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(sidebar.el.querySelector('.sidebar-row--workspace')!)
    pick('Rename…')
    expect(document.querySelector('.name-prompt')).not.toBeNull()

    rightClick(sidebar.el.querySelectorAll('.sidebar-row--workspace')[1]!)

    expect(document.querySelector('.name-prompt')).toBeNull()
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

  it('offers the PR links ahead of Open on GitHub, and Check PR State in its own section, when both apply', async () => {
    const sidebar = await sidebarFor(fixture, ['a1'], { a1: 'fix' }, { pullRequests: { a1: pullRequest() } })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries()).toEqual([
      'Set to Idle',
      'Park',
      '—',
      'Open Pull Request #42',
      'Copy Pull Request Link',
      'Open on GitHub',
      'Open in VS Code',
      'Open in iTerm2',
      '—',
      'Check PR State',
      '—',
      'Copy Path',
      'Reveal in Finder',
      '—',
      'Rename…',
      'Work Status ▸',
      'Settings…',
      '—',
      'Archive',
    ])
    sidebar.dispose()
  })

  it('offers no PR links without a PR, and no Check PR State without a known branch', async () => {
    const sidebar = await sidebarFor(fixture)

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries().some((entry) => entry.includes('Pull Request') || entry === 'Check PR State')).toBe(false)
    sidebar.dispose()
  })

  it('offers Check PR State with a known branch and no PR', async () => {
    const sidebar = await sidebarFor(fixture, [], { a1: 'fix' })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries().slice(3, 8)).toEqual(['Open in VS Code', 'Open in iTerm2', '—', 'Check PR State', '—'])
    sidebar.dispose()
  })

  it('offers the PR links with a PR and no known branch', async () => {
    const sidebar = await sidebarFor(fixture, [], {}, { pullRequests: { a1: pullRequest() } })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries().slice(3, 8)).toEqual(['Open Pull Request #42', 'Copy Pull Request Link', 'Open in VS Code', 'Open in iTerm2', '—'])
    sidebar.dispose()
  })

  it('names the polled PR number over the discovered one', async () => {
    const sidebar = await sidebarFor(fixture, [], {}, {
      pullRequests: { a1: pullRequest() },
      ciPolls: { a1: { pullRequest: pullRequest({ number: 43, url: 'https://github.com/o/steward/pull/43' }), ciStatus: null, reviews: [], reviewRequests: [], checkCounts: countChecks([]) } },
    })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)

    expect(menuEntries()[3]).toBe('Open Pull Request #43')
    sidebar.dispose()
  })

  it('sends only the worktree id to open the PR', async () => {
    const sidebar = await sidebarFor(fixture, [], {}, { pullRequests: { a1: pullRequest() } })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Open Pull Request #42')

    expect(spies.openPullRequest).toHaveBeenCalledWith('a1')
    sidebar.dispose()
  })

  it('copies the markdown link of the PR the row shows', async () => {
    const sidebar = await sidebarFor(fixture, [], {}, {
      pullRequests: { a1: pullRequest() },
      ciPolls: { a1: { pullRequest: pullRequest({ number: 43, url: 'https://github.com/upstream/steward/pull/43' }), ciStatus: null, reviews: [], reviewRequests: [], checkCounts: countChecks([]) } },
    })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Copy Pull Request Link')

    expect(spies.writeText).toHaveBeenCalledWith('[steward#43](https://github.com/upstream/steward/pull/43)')
    sidebar.dispose()
  })

  it('rechecks the worktree by id from Check PR State', async () => {
    const sidebar = await sidebarFor(fixture, [], { a1: 'fix' })

    rightClick(sidebar.el.querySelector('.sidebar-row--worktree')!)
    pick('Check PR State')

    expect(spies.recheckPullRequest).toHaveBeenCalledWith('a1')
    sidebar.dispose()
  })
})
