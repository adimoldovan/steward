import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangedFilesView, DEBOUNCE_MS } from '../../../src/renderer/changedFiles.ts'
import type { WatchSignal } from '../../../src/shared/fileSystem.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { GitLog } from '../../../src/shared/gitLog.ts'
import type { GitNetworkOutcome, GitWriteOutcome } from '../../../src/shared/gitNetwork.ts'
import type { GitFileKind, GitFileStatus, WorkspaceGitStatus } from '../../../src/shared/gitStatus.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'a',
    name: 'project',
    path: '/root',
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

function status(overrides: Partial<WorkspaceGitStatus> = {}): WorkspaceGitStatus {
  return {
    repositoryRoot: '/root',
    branch: { type: 'unknown' },
    aheadCount: 0,
    behindCount: 0,
    staged: [],
    unstaged: [],
    statusUnreadable: false,
    ...overrides,
  }
}

function file(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true, ...overrides }
}

let changedHandlers: Set<(workspaceID: string, signal: WatchSignal) => void>

function fireChanged(workspaceID: string, signal: WatchSignal = { paths: null, treeChanged: false, statusChanged: true, refsChanged: true }): void {
  for (const handler of [...changedHandlers]) handler(workspaceID, signal)
}

type WriteCall =
  | { readonly kind: 'stage'; readonly workspaceID: string; readonly path: string }
  | { readonly kind: 'unstage'; readonly workspaceID: string; readonly path: string }
  | { readonly kind: 'discard'; readonly workspaceID: string; readonly status: GitFileStatus; readonly staged: boolean }

type NetworkCall = { readonly kind: 'fetch' | 'pull' | 'push'; readonly workspaceID: string }

interface Stubs {
  readonly calls: string[]
  answer: (workspaceID: string) => Promise<WorkspaceGitStatus>
  readonly writes: WriteCall[]
  writeAnswer: () => Promise<GitWriteOutcome>
  readonly networkCalls: NetworkCall[]
  networkAnswer: () => Promise<GitNetworkOutcome>
  logAnswer?: GitLog
  logLimits?: number[]
}

function stubApi(stubs: Stubs): StewardApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => Promise.resolve({ ok: true, workspaces: [] }),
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
      mutate: () => Promise.resolve({ outcome: 'refused' }),
      remove: () => Promise.resolve({ outcome: 'refused' } as const),
      onEvicted: () => () => {},
      onSelect: () => () => {},
      onChanged: () => () => {},
    },
    worktrees: {
      create: () => Promise.resolve(null),
      quickCreate: () => Promise.resolve(null),
      rename: () => Promise.resolve(null),
      usedNames: () => Promise.resolve([]),
      existing: () => Promise.resolve({ type: 'unavailable', message: '' }),
      archive: () => Promise.resolve(null),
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
      list: () => Promise.resolve({ kind: 'unavailable' }),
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
      onChanged: (cb) => {
        changedHandlers.add(cb)
        return () => changedHandlers.delete(cb)
      },
    },
    git: {
      status: (id) => {
        stubs.calls.push(id)
        return stubs.answer(id)
      },
      stage: (workspaceID, path) => {
        stubs.writes.push({ kind: 'stage', workspaceID, path })
        return stubs.writeAnswer()
      },
      unstage: (workspaceID, path) => {
        stubs.writes.push({ kind: 'unstage', workspaceID, path })
        return stubs.writeAnswer()
      },
      discard: (workspaceID, status, staged) => {
        stubs.writes.push({ kind: 'discard', workspaceID, status, staged })
        return stubs.writeAnswer()
      },
      diff: () => Promise.resolve({ kind: 'empty' as const }),
      log: (_id, limit) => {
        stubs.logLimits?.push(limit)
        return Promise.resolve(stubs.logAnswer ?? { commits: [], hasMore: false, upstream: null, base: null })
      },
      commitFiles: () => Promise.resolve(null),
      commitDiff: () => Promise.resolve({ kind: 'empty' as const }),
      fetch: (workspaceID) => {
        stubs.networkCalls.push({ kind: 'fetch', workspaceID })
        return stubs.networkAnswer()
      },
      pull: (workspaceID) => {
        stubs.networkCalls.push({ kind: 'pull', workspaceID })
        return stubs.networkAnswer()
      },
      push: (workspaceID) => {
        stubs.networkCalls.push({ kind: 'push', workspaceID })
        return stubs.networkAnswer()
      },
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

function makeStubs(
  answer: (workspaceID: string) => Promise<WorkspaceGitStatus>,
  writeAnswer: () => Promise<GitWriteOutcome> = () => Promise.resolve({ ok: true }),
  networkAnswer: () => Promise<GitNetworkOutcome> = () => Promise.resolve({ ok: true }),
): Stubs {
  return { calls: [], answer, writes: [], writeAnswer, networkCalls: [], networkAnswer }
}

beforeEach(() => {
  changedHandlers = new Set()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('the four states', () => {
  it('renders blank — no message, no rows — until the first read for the workspace lands', async () => {
    let release: ((s: WorkspaceGitStatus) => void) | null = null
    const stubs = makeStubs(() => new Promise((resolve) => (release = resolve)))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files__content')?.children).toHaveLength(0)

    release!(status())
    await tick()
    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('No Changes')

    view.dispose()
  })

  it('shows Not a Git Repository when the workspace is not inside a repository', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ repositoryRoot: null })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('Not a Git Repository')

    view.dispose()
  })

  it('shows Status Unavailable rather than a false "clean tree" when the read itself failed', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ statusUnreadable: true, staged: [], unstaged: [] })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('Status Unavailable')

    view.dispose()
  })

  it('shows the Commits section under No Changes', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    stubs.logAnswer = {
      commits: [{ hash: 'a'.repeat(40), subject: 's', message: 's', author: 'me', date: '2026-01-01T00:00:00Z', pushed: true, tags: [], branchOnly: false }],
      hasMore: false,
      upstream: null,
      base: null,
    }
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const children = [...view.el.querySelector('.changed-files__content')!.children]
    expect(children[0]?.textContent).toBe('No Changes')
    expect(children[1]?.classList.contains('commit-history')).toBe(true)

    view.dispose()
  })

  it('reads the log again with the same limit when a ref moves, and not for a change that moves none', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    stubs.logLimits = []
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()
    expect(stubs.logLimits).toEqual([50])

    fireChanged('a', { paths: ['/root/src/a.ts'], treeChanged: false, statusChanged: true, refsChanged: false })
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 50))
    expect(stubs.calls).toEqual(['a', 'a'])
    expect(stubs.logLimits).toEqual([50])

    fireChanged('a')
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 50))
    expect(stubs.logLimits).toEqual([50, 50])

    view.dispose()
  })

  it('reads status and the log for a ref move that reports no status change', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    stubs.logLimits = []
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    fireChanged('a', { paths: [], treeChanged: false, statusChanged: false, refsChanged: true })
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 50))
    expect(stubs.calls).toEqual(['a', 'a'])
    expect(stubs.logLimits).toEqual([50, 50])

    view.dispose()
  })

  it('keeps a ref move from a burst whose last signal moved none', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    stubs.logLimits = []
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    fireChanged('a')
    fireChanged('a', { paths: ['/root/src/a.ts'], treeChanged: false, statusChanged: true, refsChanged: false })
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 50))
    expect(stubs.logLimits).toEqual([50, 50])

    view.dispose()
  })

  it('re-reads status and the log from the branch header refresh button', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })))
    stubs.logLimits = []
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()

    view.el.querySelector<HTMLButtonElement>('.changed-files-branch button[aria-label="Refresh"]')!.click()
    await tick()
    expect(stubs.calls).toEqual(['a', 'a'])
    expect(stubs.logLimits).toEqual([50, 50])

    view.dispose()
  })

  it('reads the log again after a fetch lands', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })))
    stubs.logLimits = []
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()

    openBranchMenu(view)
    clickMenuItem('Fetch')
    await tick()
    expect(stubs.logLimits).toEqual([50, 50])

    view.dispose()
  })

  it('keeps keyboard focus on the refresh button across the redraw it starts', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    document.body.append(view.el)
    view.show(workspace({ id: 'a' }))
    await tick()

    const before = view.el.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
    before.focus()
    before.click()
    await tick()
    const after = view.el.querySelector('button[aria-label="Refresh"]')
    expect(after).not.toBe(before)
    expect(document.activeElement).toBe(after)

    view.dispose()
  })

  it('shows no refresh button when there is no branch header', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('button[aria-label="Refresh"]')).toBeNull()

    view.dispose()
  })

  it('keeps keyboard focus on the same commit row and section header across a redraw', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ unstaged: [file()] })))
    const commit = { subject: 's', message: 's', author: 'me', date: '2026-01-01T00:00:00Z', pushed: true, tags: [], branchOnly: false }
    stubs.logAnswer = { commits: [{ ...commit, hash: 'a'.repeat(40) }, { ...commit, hash: 'b'.repeat(40) }], hasMore: false, upstream: null, base: null }
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    document.body.append(view.el)
    view.show(workspace())
    await tick()

    const before = view.el.querySelector<HTMLElement>(`[data-commit="${'b'.repeat(40)}"]`)!
    before.focus()
    fireChanged('a')
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 50))
    const after = view.el.querySelector(`[data-commit="${'b'.repeat(40)}"]`)
    expect(after).not.toBe(before)
    expect(document.activeElement).toBe(after)

    const header = view.el.querySelector<HTMLElement>('.changed-files-section__header')!
    header.focus()
    header.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const newHeader = view.el.querySelector('.changed-files-section__header')
    expect(newHeader?.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(newHeader)

    const historyHeader = view.el.querySelector<HTMLElement>('[data-focus="section:history"]')!
    historyHeader.focus()
    historyHeader.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(document.activeElement).not.toBe(historyHeader)
    expect(document.activeElement).toBe(view.el.querySelector('[data-focus="section:history"]'))

    view.dispose()
  })

  it('focuses the row now in its place when the focused one is not drawn again', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    const commit = { subject: 's', message: 's', author: 'me', date: '2026-01-01T00:00:00Z', pushed: true, tags: [], branchOnly: false }
    stubs.logAnswer = { commits: [{ ...commit, hash: 'a'.repeat(40) }], hasMore: true, upstream: null, base: null }
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    document.body.append(view.el)
    view.show(workspace())
    await tick()

    // The last page: Load more is gone, and the commit before it takes focus.
    stubs.logAnswer = { commits: [{ ...commit, hash: 'a'.repeat(40) }, { ...commit, hash: 'b'.repeat(40) }], hasMore: false, upstream: null, base: null }
    const more = view.el.querySelector<HTMLElement>('[data-focus="more"]')!
    more.focus()
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(view.el.querySelector('[data-focus="more"]')).toBeNull()
    expect(document.activeElement).toBe(view.el.querySelector(`[data-commit="${'b'.repeat(40)}"]`))

    // An amended commit: a new hash in the same place.
    stubs.logAnswer = { commits: [{ ...commit, hash: 'a'.repeat(40) }, { ...commit, hash: 'c'.repeat(40) }], hasMore: false, upstream: null, base: null }
    fireChanged('a')
    await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS + 50))
    expect(document.activeElement).toBe(view.el.querySelector(`[data-commit="${'c'.repeat(40)}"]`))

    view.dispose()
  })

  it('does not put focus back on a row under an open alert', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ unstaged: [file()] })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    document.body.append(view.el)
    view.show(workspace())
    await tick()

    view.el.querySelector<HTMLElement>('[data-focus="section:unstaged"]')!.focus()
    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    expect(view.el.querySelector('.viewer-alert')).not.toBeNull()
    expect(view.el.contains(document.activeElement)).toBe(false)

    view.dispose()
  })

  it('shows No Changes for a clean tree', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('No Changes')

    view.dispose()
  })
})

describe('the two sections', () => {
  it('shows only the sections that are non-empty, with the count in the header text', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'one.txt' }), file({ path: 'two.txt' })], unstaged: [] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const headers = [...view.el.querySelectorAll('.changed-files-section__header')]
    expect(headers.map((header) => header.textContent)).toEqual(['Staged (2)'])

    view.dispose()
  })

  it('renders Staged above Unstaged in DOM order, not merely both present somewhere', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'staged.txt' })], unstaged: [file({ path: 'unstaged.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const headers = [...view.el.querySelectorAll('.changed-files-section__header')]
    expect(headers.map((header) => header.textContent)).toEqual(['Staged (1)', 'Unstaged (1)'])
    // DOM order, not just section identity: a swap of the two `append` calls would still pass the
    // line above (same two headers, same counts) but fail this one.
    const content = view.el.querySelector('.changed-files__content')!
    const stagedIndex = [...content.children].findIndex((el) => el.textContent?.startsWith('Staged'))
    const unstagedIndex = [...content.children].findIndex((el) => el.textContent?.startsWith('Unstaged'))
    expect(stagedIndex).toBeLessThan(unstagedIndex)

    view.dispose()
  })

  it('renders a file with both a staged and an unstaged half as two separate rows, one per section', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'both.txt' })], unstaged: [file({ path: 'both.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-file-row[data-path="both.txt"][data-side="staged"]')).not.toBeNull()
    expect(view.el.querySelector('.changed-file-row[data-path="both.txt"][data-side="unstaged"]')).not.toBeNull()

    view.dispose()
  })

  it('collapses a section on a header click without touching the other section', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'staged.txt' })], unstaged: [file({ path: 'unstaged.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const findStagedHeader = (): Element =>
      [...view.el.querySelectorAll('.changed-files-section__header')].find((header) =>
        header.textContent?.startsWith('Staged'),
      )!
    findStagedHeader().dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(view.el.querySelector('[data-path="staged.txt"]')).toBeNull()
    expect(view.el.querySelector('[data-path="unstaged.txt"]')).not.toBeNull()
    // A fresh query: `render()` rebuilds the section, so the header clicked above is a detached node now.
    expect(findStagedHeader().getAttribute('aria-expanded')).toBe('false')

    view.dispose()
  })
})

describe('row content', () => {
  // The badge table, pinned one kind at a time: M/A/D/R/C/T/?/!, and the five
  // colour groups (orange, green, red, blue, secondary) — copied/renamed share blue and
  // modified/typeChanged share orange and deleted/conflicted share red, so each expectation below
  // is independent of the others in the same group.
  const badges: ReadonlyArray<{ kind: GitFileKind; letter: string; colorClass: string }> = [
    { kind: 'modified', letter: 'M', colorClass: 'changed-file-row__badge--modified' },
    { kind: 'added', letter: 'A', colorClass: 'changed-file-row__badge--added' },
    { kind: 'deleted', letter: 'D', colorClass: 'changed-file-row__badge--deleted' },
    { kind: 'renamed', letter: 'R', colorClass: 'changed-file-row__badge--renamed' },
    { kind: 'copied', letter: 'C', colorClass: 'changed-file-row__badge--renamed' },
    { kind: 'typeChanged', letter: 'T', colorClass: 'changed-file-row__badge--modified' },
    { kind: 'untracked', letter: '?', colorClass: 'changed-file-row__badge--untracked' },
    { kind: 'conflicted', letter: '!', colorClass: 'changed-file-row__badge--deleted' },
  ]

  it.each(badges)('shows "$letter" with class $colorClass for a $kind row', async ({ kind, letter, colorClass }) => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ kind, path: 'f.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const badge = view.el.querySelector('.changed-file-row__badge')!
    expect(badge.textContent).toBe(letter)
    expect(badge.className).toContain(colorClass)

    view.dispose()
  })

  it('shows "← originalPath" as the secondary line for a rename', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(
        status({ staged: [file({ kind: 'renamed', path: 'new.ts', originalPath: 'old.ts' })], unstaged: [] }),
      ),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-file-row__secondary')?.textContent).toBe('← old.ts')

    view.dispose()
  })

  it('shows the containing directory otherwise, and no secondary line at the repo root', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(
        status({ staged: [file({ path: 'src/util.ts' }), file({ path: 'root.txt' })], unstaged: [] }),
      ),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const rows = [...view.el.querySelectorAll('.changed-file-row')]
    const nested = rows.find((row) => row.getAttribute('data-path') === 'src/util.ts')!
    const root = rows.find((row) => row.getAttribute('data-path') === 'root.txt')!
    expect(nested.querySelector('.changed-file-row__secondary')?.textContent).toBe('src')
    expect(root.querySelector('.changed-file-row__secondary')).toBeNull()

    view.dispose()
  })

  it('dims a non-UTF-8 path and wires no click action for it', async () => {
    const onOpenDiff = vi.fn()
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'bad.txt', pathIsValid: false })], unstaged: [] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const row = view.el.querySelector('.changed-file-row[data-path="bad.txt"]')!
    expect(row.className).toContain('changed-file-row--dim')
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onOpenDiff).not.toHaveBeenCalled()

    view.dispose()
  })

  it('also dims an untracked-directory entry, even with a valid UTF-8 path', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ kind: 'untracked', path: 'newDir/' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-file-row')?.className).toContain('changed-file-row--dim')

    view.dispose()
  })

  it('calls onOpenDiff with the path and which side on a click of an ordinary row', async () => {
    const onOpenDiff = vi.fn()
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ path: 'edited.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    view.el.querySelector('.changed-file-row[data-path="edited.txt"]')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    )
    expect(onOpenDiff).toHaveBeenCalledWith('edited.txt', 'unstaged')

    view.dispose()
  })
})

function menuItemLabels(): string[] {
  return [...document.body.querySelectorAll('.file-tree-menu__item')].map((el) => el.textContent ?? '')
}

function clickMenuItem(label: string): void {
  const target = [...document.body.querySelectorAll('.file-tree-menu__item')].find((el) => el.textContent === label)
  if (!(target instanceof HTMLElement)) throw new Error(`no menu item "${label}"`)
  target.click()
}

function openMenu(view: ChangedFilesView, path: string, staged: boolean): void {
  view.el
    .querySelector(`.changed-file-row[data-path="${path}"][data-side="${staged ? 'staged' : 'unstaged'}"]`)!
    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
}

function alertButton(view: ChangedFilesView, label: string): void {
  const target = [...view.el.querySelectorAll('.viewer-alert__button')].find((el) => el.textContent === label)
  if (!(target instanceof HTMLElement)) throw new Error(`no alert button "${label}"`)
  target.click()
}

describe('context menu', () => {
  it('offers Stage for an unstaged row and Unstage for a staged row, never both', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'staged.txt' })], unstaged: [file({ path: 'unstaged.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'staged.txt', true)
    expect(menuItemLabels()).toContain('Unstage')
    expect(menuItemLabels()).not.toContain('Stage')
    clickMenuItem('Unstage')

    await tick()
    openMenu(view, 'unstaged.txt', false)
    expect(menuItemLabels()).toContain('Stage')
    expect(menuItemLabels()).not.toContain('Unstage')
    clickMenuItem('Stage')

    view.dispose()
  })

  it('offers Open Source only when the row is openable (excludes a deleted file)', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ kind: 'deleted', path: 'gone.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'gone.txt', false)
    expect(menuItemLabels()).not.toContain('Open Source')
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Cancel')

    view.dispose()
  })

  it('Open Source calls the callback with the repo-root-resolved absolute path, not a git call', async () => {
    const onOpenSource = vi.fn()
    const stubs = makeStubs(() =>
      Promise.resolve(status({ repositoryRoot: '/root', staged: [], unstaged: [file({ path: 'src/a.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource })
    view.show(workspace())
    await tick()

    openMenu(view, 'src/a.txt', false)
    expect(menuItemLabels()).toContain('Open Source')
    clickMenuItem('Open Source')

    expect(onOpenSource).toHaveBeenCalledWith('/root/src/a.txt')
    expect(stubs.writes).toEqual([])

    view.dispose()
  })

  it('attaches no context menu at all for a non-UTF-8 path — not a disabled one', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ path: 'bad.txt', pathIsValid: false })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'bad.txt', false)
    expect(document.body.querySelector('.file-tree-menu')).toBeNull()

    view.dispose()
  })

  // The gate is `pathIsValid`, not the row's `!dim` (`isDiffViewable`) — an untracked-directory row
  // is dim (isDiffViewable false, trailing slash) but has a perfectly valid path, and stage/discard
  // both work on it (`clean -f -d` covers a directory). Swapping the predicate would hide the menu
  // here even though the row is fully actionable.
  it('still attaches a context menu on a dim untracked-directory row, since its path is valid', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ kind: 'untracked', path: 'newDir/' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const row = view.el.querySelector('.changed-file-row[data-path="newDir/"]')!
    expect(row.className).toContain('changed-file-row--dim')

    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    expect(menuItemLabels()).toContain('Stage')
    expect(menuItemLabels()).toContain('Discard Changes…')
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Cancel')

    view.dispose()
  })

  // Order: Open Source, then Stage/Unstage, then Discard Changes… — pinned as a whole array
  // so reversing `items` (or any other reorder) fails, not merely "contains the same three labels".
  it('lists items in order: Open Source, Stage/Unstage, Discard Changes…', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(
        status({ staged: [file({ path: 'staged.txt' })], unstaged: [file({ path: 'unstaged.txt' })] }),
      ),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'unstaged.txt', false)
    expect(menuItemLabels()).toEqual(['Open Source', 'Stage', 'Discard Changes…'])
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Cancel')

    openMenu(view, 'staged.txt', true)
    expect(menuItemLabels()).toEqual(['Open Source', 'Unstage', 'Discard Changes…'])
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Cancel')

    view.dispose()
  })

  it('cancels the discard confirmation on Escape, matching FileViewerView', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ path: 'a.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    expect(view.el.querySelector('.viewer-alert')).not.toBeNull()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(view.el.querySelector('.viewer-alert')).toBeNull()
    expect(stubs.writes).toEqual([])

    view.dispose()
  })
})

describe('stage, unstage, discard', () => {
  it('stages on click, with no confirmation, and refreshes the pane on success', async () => {
    let reads = 0
    const stubs = makeStubs(() => {
      reads += 1
      return Promise.resolve(
        reads === 1
          ? status({ staged: [], unstaged: [file({ path: 'a.txt' })] })
          : status({ staged: [file({ path: 'a.txt' })], unstaged: [] }),
      )
    })
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Stage')
    await tick()
    await tick()

    expect(stubs.writes).toEqual([{ kind: 'stage', workspaceID: 'a', path: 'a.txt' }])
    // The explicit refresh landed: the row is now in the Staged section.
    expect(view.el.querySelector('.changed-file-row[data-path="a.txt"][data-side="staged"]')).not.toBeNull()
    expect(view.el.querySelector('.viewer-alert')).toBeNull()

    view.dispose()
  })

  it('unstages on click, with no confirmation', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'a.txt' })], unstaged: [] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', true)
    clickMenuItem('Unstage')
    await tick()

    expect(stubs.writes).toEqual([{ kind: 'unstage', workspaceID: 'a', path: 'a.txt' }])

    view.dispose()
  })

  it('does not call git.discard until the confirmation is accepted', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ path: 'a.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')

    expect(stubs.writes).toEqual([])
    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Discard changes to “a.txt”?')

    view.dispose()
  })

  it('cancelling the confirmation calls git.discard never', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ path: 'a.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Cancel')

    expect(view.el.querySelector('.viewer-alert')).toBeNull()
    expect(stubs.writes).toEqual([])

    view.dispose()
  })

  it('shows the exact staged-half warning when discarding the staged half of a modified file', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'a.txt' })], unstaged: [] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', true)
    clickMenuItem('Discard Changes…')

    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      'This restores “a.txt” to the last commit, discarding both its staged and unstaged changes. This can\'t be undone.',
    )

    view.dispose()
  })

  it('shows the untracked-delete warning for an untracked file', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [], unstaged: [file({ kind: 'untracked', path: 'junk.txt' })] })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'junk.txt', false)
    clickMenuItem('Discard Changes…')

    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      '“junk.txt” is untracked. Discarding permanently deletes it. This can\'t be undone.',
    )

    view.dispose()
  })

  it('confirming discard calls git.discard with the row status and which group it was in, then refreshes', async () => {
    let reads = 0
    const stubs = makeStubs(() => {
      reads += 1
      return Promise.resolve(
        reads === 1 ? status({ staged: [], unstaged: [file({ path: 'a.txt' })] }) : status(),
      )
    })
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Discard')
    await tick()

    expect(stubs.writes).toEqual([
      { kind: 'discard', workspaceID: 'a', status: file({ path: 'a.txt' }), staged: false },
    ])
    expect(reads).toBe(2)
    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('No Changes')

    view.dispose()
  })

  // MUTATION: hardcoding `this.performDiscard(status, false)` in `confirmDiscard`'s accept arm stays
  // green under every other discard test here, since they all discard an unstaged row. This is the
  // one test that discards a *staged* row and checks the API call's `staged` flag itself.
  it('confirming discard on a staged row calls git.discard with staged: true, not false', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ staged: [file({ path: 'a.txt' })], unstaged: [] })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', true)
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Discard')
    await tick()

    expect(stubs.writes).toEqual([
      { kind: 'discard', workspaceID: 'a', status: file({ path: 'a.txt' }), staged: true },
    ])

    view.dispose()
  })

  it('shows "Operation Failed" with git\'s own message on a failed write, and does not refresh', async () => {
    const stubs = makeStubs(
      () => Promise.resolve(status({ staged: [], unstaged: [file({ path: 'a.txt' })] })),
      () => Promise.resolve({ ok: false, message: 'Could not stage file:\nfatal: pathspec did not match' }),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Stage')
    await tick()

    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe(
      'Could not stage file:\nfatal: pathspec did not match',
    )
    // No second status read: a failure does not trigger the explicit refresh.
    expect(stubs.calls).toEqual(['a'])

    view.dispose()
  })

  // MUTATION: deleting `afterWrite`'s `id === this.workspaceID` guard stays green under every test
  // above, since none of them switch workspace while a write is in flight.
  it('does not refresh a workspace switched away from while its write was in flight', async () => {
    let release: ((s: WorkspaceGitStatus) => void) | null = null
    const stubs = makeStubs((id) => {
      if (id === 'b') return Promise.resolve(status())
      return new Promise((resolve) => (release = resolve))
    })
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    release!(status({ staged: [], unstaged: [file({ path: 'a.txt' })] }))
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Stage') // the write's own promise (see stubApi) resolves only after a tick

    view.show(workspace({ id: 'b' }))
    await tick()
    await tick()

    // Only the two workspace-switch reads happened — no extra read for 'a' after its write landed.
    expect(stubs.calls).toEqual(['a', 'b'])

    view.dispose()
  })

  // MUTATION: appending `alertEl` to `contentEl` instead of `this.el` stays green under every test
  // above, since none of them force a re-render while an alert is open. `render()` clears `contentEl`
  // on every status read, so an alert living there would vanish under a re-read mid-interaction.
  it('keeps the open confirm alert across a status re-read that lands while it is up', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(() => Promise.resolve(status({ staged: [], unstaged: [file({ path: 'a.txt' })] })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await vi.advanceTimersByTimeAsync(0)

    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    expect(view.el.querySelector('.viewer-alert__title')).not.toBeNull()

    // A status re-read lands mid-confirmation (e.g. the file watcher firing for an unrelated change).
    fireChanged('a')
    await vi.advanceTimersByTimeAsync(150)

    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Discard changes to “a.txt”?')

    view.dispose()
  })

  // MUTATION: dropping the `.catch(...)` after `.then(...)` on `performStage`'s write call stays
  // green under every test above (they all resolve, never reject) but leaves a rejected bridge call
  // an unhandled promise rejection — no alert, no way for the user to learn the write never ran.
  it('surfaces a rejected write as a failure alert instead of an unhandled rejection', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ staged: [], unstaged: [file({ path: 'a.txt' })] })))
    stubs.writeAnswer = () => Promise.reject(new Error('bridge exploded'))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openMenu(view, 'a.txt', false)
    clickMenuItem('Stage')
    await tick()

    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')

    view.dispose()
  })
})

describe('refresh', () => {
  it('reads immediately on the first show for a workspace, with no debounce', () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())

    // No timer was advanced at all — a debounced first read would still be pending here.
    expect(stubs.calls).toEqual(['a'])

    view.dispose()
  })

  it('coalesces a burst of files:changed into one read, 150ms after the last one', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await vi.advanceTimersByTimeAsync(0)
    expect(stubs.calls).toEqual(['a'])

    fireChanged('a')
    await vi.advanceTimersByTimeAsync(100)
    expect(stubs.calls).toEqual(['a']) // still just the first read

    fireChanged('a') // resets the 150ms window
    await vi.advanceTimersByTimeAsync(100)
    expect(stubs.calls).toEqual(['a']) // 100ms since the reset, not 150 yet

    await vi.advanceTimersByTimeAsync(50)
    expect(stubs.calls).toEqual(['a', 'a']) // one read for the whole burst

    view.dispose()
  })

  it('ignores a files:changed signal for a different workspace', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await vi.advanceTimersByTimeAsync(0)

    fireChanged('other-workspace')
    await vi.advanceTimersByTimeAsync(150)
    expect(stubs.calls).toEqual(['a'])

    view.dispose()
  })

  it('does not read status for a batch that cannot change it, and does for the next one that can', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await vi.advanceTimersByTimeAsync(0)

    fireChanged('a', { paths: ['/root/node_modules/x.js'], treeChanged: false, statusChanged: false, refsChanged: false })
    await vi.advanceTimersByTimeAsync(150)
    expect(stubs.calls).toEqual(['a'])

    fireChanged('a', { paths: ['/root/src/a.ts'], treeChanged: false, statusChanged: true, refsChanged: false })
    await vi.advanceTimersByTimeAsync(150)
    expect(stubs.calls).toEqual(['a', 'a'])

    view.dispose()
  })

  it('drops a read for a workspace switched away from, so it cannot land on the one switched into', async () => {
    const resolvers = new Map<string, (s: WorkspaceGitStatus) => void>()
    const stubs = makeStubs(
      (id) =>
        new Promise((resolve) => {
          resolvers.set(id, resolve)
        }),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    view.show(workspace({ id: 'b' }))
    await tick()

    // The slow read for the workspace no longer showing lands first...
    resolvers.get('a')!(status({ staged: [file({ path: 'from-a.txt' })], unstaged: [] }))
    await tick()
    expect(view.el.querySelector('[data-path="from-a.txt"]')).toBeNull()

    // ...and the one for the current workspace still wins when it lands after.
    resolvers.get('b')!(status())
    await tick()
    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('No Changes')

    view.dispose()
  })
})

function openBranchMenu(view: ChangedFilesView): void {
  view.el
    .querySelector('.changed-files-branch')!
    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
}

describe('branch header', () => {
  it('shows nothing for the default unknown branch — a failure never looks like a branch', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-branch')).toBeNull()

    view.dispose()
  })

  // MUTATION: deriving "no header" purely from `branch.type` (dropping the explicit
  // `statusUnreadable` check) stays green under every real read, since a failed read always carries
  // `branch: unknown` too — only this otherwise-impossible combination can catch a dropped guard.
  it('shows nothing when statusUnreadable is set, even if branch happens to be populated', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ statusUnreadable: true, branch: { type: 'named', name: 'main' } })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-branch')).toBeNull()

    view.dispose()
  })

  it('shows the branch name with no badges and a bare tooltip when ahead/behind are both zero', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const header = view.el.querySelector('.changed-files-branch')
    expect(header?.querySelector('.changed-files-branch__name')?.textContent).toBe('main')
    expect(header?.getAttribute('title')).toBe('Current branch: main')
    expect(header?.querySelector('.changed-files-branch__badge--ahead')).toBeNull()
    expect(header?.querySelector('.changed-files-branch__badge--behind')).toBeNull()

    view.dispose()
  })

  it('shows "detached HEAD" for a detached branch, with no context menu attached at all', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'detached' } })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const header = view.el.querySelector('.changed-files-branch')
    expect(header?.querySelector('.changed-files-branch__name')?.textContent).toBe('detached HEAD')

    // MUTATION: attaching the menu but disabling its items stays green under a check that only
    // looks for a disabled item — a detached HEAD gets no menu at all, not a greyed-out one.
    openBranchMenu(view)
    expect(document.body.querySelector('.file-tree-menu')).toBeNull()

    view.dispose()
  })

  it('shows only the ahead badge, with an up arrow, when only ahead is above zero', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ branch: { type: 'named', name: 'main' }, aheadCount: 2, behindCount: 0 })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const ahead = view.el.querySelector('.changed-files-branch__badge--ahead')
    expect(ahead?.textContent).toBe('2')
    expect(ahead?.querySelector('.codicon-arrow-up')).not.toBeNull()
    expect(view.el.querySelector('.changed-files-branch__badge--behind')).toBeNull()

    view.dispose()
  })

  it('shows only the behind badge, with a down arrow, when only behind is above zero', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ branch: { type: 'named', name: 'main' }, aheadCount: 0, behindCount: 3 })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    const behind = view.el.querySelector('.changed-files-branch__badge--behind')
    expect(behind?.textContent).toBe('3')
    expect(behind?.querySelector('.codicon-arrow-down')).not.toBeNull()
    expect(view.el.querySelector('.changed-files-branch__badge--ahead')).toBeNull()

    view.dispose()
  })

  it('builds the exact tooltip text — plural ahead, behind with no singular form', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ branch: { type: 'named', name: 'main' }, aheadCount: 2, behindCount: 3 })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-branch')?.getAttribute('title')).toBe(
      'Current branch: main — 2 un-pushed commits, 3 to pull',
    )

    view.dispose()
  })

  it('uses the singular form for exactly one un-pushed commit', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ branch: { type: 'named', name: 'main' }, aheadCount: 1, behindCount: 0 })),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-branch')?.getAttribute('title')).toBe(
      'Current branch: main — 1 un-pushed commit',
    )

    view.dispose()
  })
})

describe('branch header context menu', () => {
  it('offers Fetch, Pull, Push in that order for a named branch', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace())
    await tick()

    openBranchMenu(view)
    expect(menuItemLabels()).toEqual(['Fetch', 'Pull', 'Push'])

    view.dispose()
  })

  it('runs fetch for the current workspace when Fetch is clicked', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()

    openBranchMenu(view)
    clickMenuItem('Fetch')
    await tick()

    expect(stubs.networkCalls).toEqual([{ kind: 'fetch', workspaceID: 'a' }])

    view.dispose()
  })

  it('runs pull and push from their own menu items, not fetch', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })))
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()

    openBranchMenu(view)
    clickMenuItem('Pull')
    await tick()
    openBranchMenu(view)
    clickMenuItem('Push')
    await tick()

    expect(stubs.networkCalls).toEqual([
      { kind: 'pull', workspaceID: 'a' },
      { kind: 'push', workspaceID: 'a' },
    ])

    view.dispose()
  })

  it('shows a spinner instead of the badges, and disables all three items, while one is in flight', async () => {
    let release: ((o: GitNetworkOutcome) => void) | null = null
    const stubs = makeStubs(
      () => Promise.resolve(status({ branch: { type: 'named', name: 'main' }, aheadCount: 1 })),
      undefined,
      () => new Promise((resolve) => (release = resolve)),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()

    openBranchMenu(view)
    clickMenuItem('Fetch')
    await tick()

    expect(view.el.querySelector('.changed-files-branch__spinner')).not.toBeNull()
    expect(view.el.querySelector('.changed-files-branch__badge--ahead')).toBeNull()

    openBranchMenu(view)
    const items = [...document.body.querySelectorAll('.file-tree-menu__item')]
    const fetchItem = items.find((el) => el.textContent === 'Fetch')
    const pullItem = items.find((el) => el.textContent === 'Pull')
    const pushItem = items.find((el) => el.textContent === 'Push')
    // MUTATION: `{ label: 'Pull', disabled: false, ... }` (only Fetch/Push wired to `inFlight`)
    // stays green if only one item's `aria-disabled` is read — all three share one boolean.
    expect(fetchItem?.getAttribute('aria-disabled')).toBe('true')
    expect(pullItem?.getAttribute('aria-disabled')).toBe('true')
    expect(pushItem?.getAttribute('aria-disabled')).toBe('true')
    // MUTATION: an item that reads as disabled but is still wired up stays green under a check that
    // only reads the class/attribute — clicking it must also do nothing.
    pushItem!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(stubs.networkCalls).toEqual([{ kind: 'fetch', workspaceID: 'a' }])

    release!({ ok: true })
    await tick()

    view.dispose()
  })

  // Finding B7: `gitQueue` is app-wide, so the new workspace's own action would queue behind the old
  // one anyway — but the header shouldn't show the *old* workspace's spinner and disabled menu while
  // it waits.
  it('does not carry an in-flight spinner or a disabled menu over to a workspace switched into', async () => {
    let release: ((o: GitNetworkOutcome) => void) | null = null
    const stubs = makeStubs(
      (id) => Promise.resolve(status({ branch: { type: 'named', name: id === 'a' ? 'main' : 'other' } })),
      undefined,
      () => new Promise((resolve) => (release = resolve)),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()

    openBranchMenu(view)
    clickMenuItem('Fetch')
    await tick()
    expect(view.el.querySelector('.changed-files-branch__spinner')).not.toBeNull()

    // MUTATION: not resetting `branchActionInFlight` in `show()` leaves the spinner (and every menu
    // item disabled) showing for workspace "b", which never asked for a fetch of its own.
    view.show(workspace({ id: 'b' }))
    await tick()

    expect(view.el.querySelector('.changed-files-branch__spinner')).toBeNull()
    expect(view.el.querySelector('.changed-files-branch__name')?.textContent).toBe('other')

    openBranchMenu(view)
    const items = [...document.body.querySelectorAll('.file-tree-menu__item')]
    expect(items).toHaveLength(3)
    expect(items.every((el) => el.getAttribute('aria-disabled') !== 'true')).toBe(true)

    // Lets the stale "a" fetch resolve so it doesn't leak into the next test.
    release!({ ok: true })
    await tick()

    view.dispose()
  })

  it('shows the "Operation Failed" alert with the outcome message on a failed push', async () => {
    const stubs = makeStubs(
      () => Promise.resolve(status({ branch: { type: 'named', name: 'main' } })),
      undefined,
      () => Promise.resolve({ ok: false, message: 'Could not push:\nrejected' }),
    )
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()

    openBranchMenu(view)
    clickMenuItem('Push')
    await tick()

    expect(view.el.querySelector('.viewer-alert__title')?.textContent).toBe('Operation Failed')
    expect(view.el.querySelector('.viewer-alert__message')?.textContent).toBe('Could not push:\nrejected')

    alertButton(view, 'OK')
    expect(view.el.querySelector('.viewer-alert')).toBeNull()

    view.dispose()
  })

  it('re-reads status after a successful action, so a fresh ahead/behind count replaces the stale one', async () => {
    let readCount = 0
    const stubs = makeStubs(() => {
      readCount += 1
      return Promise.resolve(
        status({ branch: { type: 'named', name: 'main' }, aheadCount: readCount === 1 ? 1 : 0 }),
      )
    })
    vi.stubGlobal('steward', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {} })
    view.show(workspace({ id: 'a' }))
    await tick()
    expect(stubs.calls).toEqual(['a'])
    expect(view.el.querySelector('.changed-files-branch__badge--ahead')).not.toBeNull()

    openBranchMenu(view)
    clickMenuItem('Push')
    await tick()

    expect(stubs.calls).toEqual(['a', 'a'])
    expect(view.el.querySelector('.changed-files-branch__badge--ahead')).toBeNull()

    view.dispose()
  })
})
