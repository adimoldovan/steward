import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActivityPaneView } from '../../../src/renderer/activityPane.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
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

interface Stubs {
  textByWorkspace: Map<string, string>
  logCalls: string[]
  refreshHandlers: Set<() => void>
}

function makeStubs(): Stubs {
  return { textByWorkspace: new Map(), logCalls: [], refreshHandlers: new Set() }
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
      log: (workspaceID: string) => {
        stubs.logCalls.push(workspaceID)
        return Promise.resolve({ path: `/config/activity/${workspaceID}.log`, text: stubs.textByWorkspace.get(workspaceID) ?? '' })
      },
      onRefresh: (cb: () => void) => {
        stubs.refreshHandlers.add(cb)
        return () => stubs.refreshHandlers.delete(cb)
      },
    },
  }
}

function header(view: ActivityPaneView): HTMLElement {
  return view.el.querySelector('.activity-pane__header') as HTMLElement
}

function logText(view: ActivityPaneView): string | null {
  return view.el.querySelector('.activity-pane__log')?.textContent ?? null
}

let stubs: Stubs

beforeEach(() => {
  stubs = makeStubs()
  vi.stubGlobal('steward', stubApi(stubs))
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const ENTRY = '── 2026-01-01 09:05:03 · ok · 120ms\n$ git status\nclean\n\n'

async function expanded(id = 'a'): Promise<ActivityPaneView> {
  const view = new ActivityPaneView()
  document.body.append(view.el)
  view.show(workspace({ id }))
  header(view).click()
  await tick()
  return view
}

describe('ActivityPaneView', () => {
  it('starts collapsed, with just the header and no read', async () => {
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    await tick()

    expect(header(view).getAttribute('aria-expanded')).toBe('false')
    expect(header(view).textContent?.trim()).toBe('Activity')
    expect(view.el.querySelector('.activity-pane__content')?.hasAttribute('hidden')).toBe(true)
    expect(stubs.logCalls).toEqual([])
    view.dispose()
  })

  it('expanding reads the log and shows its path, and "Nothing run yet." for an empty one', async () => {
    const view = await expanded()

    expect(stubs.logCalls).toEqual(['a'])
    expect(header(view).getAttribute('aria-expanded')).toBe('true')
    expect(view.el.querySelector('.activity-pane__path')?.textContent).toBe('/config/activity/a.log')
    expect(view.el.querySelector('.activity-pane__empty')?.textContent).toBe('Nothing run yet.')
    expect(logText(view)).toBeNull()
    view.dispose()
  })

  it('shows the whole file as one block of text', async () => {
    stubs.textByWorkspace.set('a', ENTRY + ENTRY.replace('git status', 'git fetch'))
    const view = await expanded()

    expect(logText(view)).toBe(ENTRY + ENTRY.replace('git status', 'git fetch'))
    view.dispose()
  })

  // MUTATION: re-reading only once leaves this red — the second expand would show the first read.
  it('collapse then re-expand re-reads, showing what ran while it was shut', async () => {
    stubs.textByWorkspace.set('a', ENTRY)
    const view = await expanded()
    header(view).click() // collapse
    stubs.textByWorkspace.set('a', ENTRY + ENTRY)
    header(view).click() // re-expand
    await tick()

    expect(stubs.logCalls).toEqual(['a', 'a'])
    expect(logText(view)).toBe(ENTRY + ENTRY)
    view.dispose()
  })

  it('leaves an unchanged log in place, so a selection in it survives a refresh', async () => {
    stubs.textByWorkspace.set('a', ENTRY)
    const view = await expanded()
    const before = view.el.querySelector('.activity-pane__log')

    for (const cb of stubs.refreshHandlers) cb()
    await tick()

    expect(stubs.logCalls).toEqual(['a', 'a'])
    expect(view.el.querySelector('.activity-pane__log')).toBe(before)
    view.dispose()
  })

  it('re-reads when the app returns to the foreground, but only while expanded', async () => {
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    await tick()

    for (const cb of stubs.refreshHandlers) cb()
    await tick()
    expect(stubs.logCalls).toEqual([])

    header(view).click()
    await tick()
    for (const cb of stubs.refreshHandlers) cb()
    await tick()
    expect(stubs.logCalls).toEqual(['a', 'a'])
    view.dispose()
  })

  it('switching workspace while expanded reads the new one\'s log', async () => {
    stubs.textByWorkspace.set('a', 'from a\n')
    stubs.textByWorkspace.set('b', 'from b\n')
    const view = await expanded('a')
    expect(logText(view)).toBe('from a\n')

    view.show(workspace({ id: 'b', name: 'other', path: '/other' }))
    await tick()

    expect(stubs.logCalls).toEqual(['a', 'b'])
    expect(logText(view)).toBe('from b\n')
    view.dispose()
  })

  it('dispose removes the pane from the document', () => {
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.dispose()
    expect(document.querySelector('.activity-pane')).toBeNull()
  })
})
