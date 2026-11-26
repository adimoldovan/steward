import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * Proves the five call sites (`fileTree.ts`, `fileViewer.ts`, `terminalPane.ts`,
 * `sidebar.ts`, `commandBar.ts`) all fall back, with no override supplied, to the *same* shared
 * `copyToClipboard` — not five independent re-implementations that merely look alike. Achieved by
 * mocking the shared module itself: a call site that reverted to its own inline
 * `navigator.clipboard.writeText` would bypass this mock and leave its assertion red.
 */
const { copySpy } = vi.hoisted(() => ({ copySpy: vi.fn() }))
vi.mock('../../../src/renderer/clipboard.ts', () => ({ copyToClipboard: copySpy }))

import { Terminal } from '@xterm/xterm'
import { CommandBarView } from '../../../src/renderer/commandBar.ts'
import { FileTreeView } from '../../../src/renderer/fileTree.ts'
import { FileViewerView } from '../../../src/renderer/fileViewer.ts'
import { GitRepoIDStore } from '../../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../../src/renderer/sidebar.ts'
import { TerminalPaneView } from '../../../src/renderer/terminalPane.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import { sessionKey } from '../../../src/shared/session.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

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

function baseApi(): StewardApi {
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
    remoteLists: { issues: () => Promise.resolve({ status: 'ok' as const, items: [] }), issuesBrowseURL: () => Promise.resolve(null), pullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), pullRequestsBrowseURL: () => Promise.resolve(null), searchPullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), onRefresh: () => () => {} },
    tasks: { list: () => Promise.resolve([]), add: () => Promise.resolve(null), update: () => Promise.resolve(null), delete: () => Promise.resolve(false) },
    linear: { keyStatus: () => Promise.resolve('notConfigured' as const), saveKey: () => Promise.resolve(false), lookUp: () => Promise.resolve(null) },
    myPullRequests: { read: () => new Promise<never>(() => undefined), repoWorkspaces: () => Promise.resolve({}) },
    lifecycle: { onDirtyDocuments: () => () => {}, onSaveDocuments: () => () => {}, ready: () => {}, updateInstalled: () => Promise.resolve(false), onUpdateInstalled: () => () => {}, restart: () => {} },
    activity: { log: () => Promise.resolve(null), onRefresh: () => () => {} },
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function clickMenu(label: string): void {
  const item = [...document.querySelectorAll('.file-tree-menu__item')].find((el) => el.textContent === label)
  if (!(item instanceof HTMLElement)) throw new Error(`no menu item "${label}"`)
  item.click()
}

const disposers: Array<() => void> = []

afterEach(() => {
  copySpy.mockClear()
  for (const dispose of disposers.splice(0)) dispose()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

async function triggerFileTreeDefault(): Promise<void> {
  const api = baseApi()
  api.files.list = (_id, dirPath) =>
    Promise.resolve(
      dirPath === '/root' ? { kind: 'ok', entries: [{ path: '/root/a.txt', name: 'a.txt', isDirectory: false }] } : { kind: 'unavailable' },
    )
  vi.stubGlobal('steward', api)
  const view = new FileTreeView({ onOpen: () => {}, onOpenPinned: () => {} })
  document.body.append(view.el)
  disposers.push(() => view.dispose())
  view.show(workspace())
  await tick()
  const copyButton = view.el.querySelector('[data-path="/root/a.txt"] .file-row__copy')
  if (!(copyButton instanceof HTMLElement)) throw new Error('no copy button rendered')
  copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

async function triggerFileViewerDefault(): Promise<void> {
  const api = baseApi()
  api.files.pathKind = () => Promise.resolve('file')
  api.files.read = () => Promise.resolve({ kind: 'text', text: 'one' })
  vi.stubGlobal('steward', api)
  const view = new FileViewerView({
    createEditor: () => ({ el: document.createElement('div'), show: () => {}, dispose: () => {} }),
    createDiffEditor: () => ({ el: document.createElement('div'), show: () => {}, dispose: () => {} }),
    createBuffer: (_path, text) => ({
      getValue: () => text,
      setValue: () => {},
      onDidChangeContent: () => ({ dispose: () => {} }),
      dispose: () => {},
    }),
  })
  document.body.append(view.el)
  disposers.push(() => view.dispose())
  view.show(workspace())
  view.open('/root/a.ts')
  await tick()
  const tab = view.el.querySelector('.tab')
  if (!(tab instanceof HTMLElement)) throw new Error('no tab rendered')
  tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
  clickMenu('Copy Path')
}

function triggerTerminalPaneDefault(): void {
  const original = Object.getOwnPropertyDescriptor(Terminal.prototype, 'onSelectionChange')
  vi.stubGlobal('steward', { terminals: { detach: () => {} } })
  vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue('selected text')
  let listener: (() => void) | null = null
  Object.defineProperty(Terminal.prototype, 'onSelectionChange', {
    configurable: true,
    get: () => (handler: () => void) => {
      listener = handler
      return { dispose: () => {} }
    },
  })
  const pane = new TerminalPaneView(sessionKey('a', 'claude'))
  if (original !== undefined) Object.defineProperty(Terminal.prototype, 'onSelectionChange', original)
  disposers.push(() => pane.dispose())
  if (listener === null) throw new Error('the pane never subscribed to selection changes')
  ;(listener as () => void)()
}

function triggerCommandBarDefault(): void {
  const bar = new CommandBarView([{ name: 'build', command: 'make build', shortcut: null }], {
    onRun: () => {},
    onOpenSettings: () => {},
  })
  document.body.append(bar.el)
  disposers.push(() => bar.dispose())
  const button = bar.el.querySelector('.command-bar__command')
  if (!(button instanceof HTMLElement)) throw new Error('no command button rendered')
  button.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  clickMenu('Copy command')
}

async function triggerSidebarDefault(): Promise<void> {
  const api = baseApi()
  api.workspaces.read = () => Promise.resolve({ ok: true, workspaces: [workspace({ path: '/code/steward' })] })
  vi.stubGlobal('steward', api)
  const store = new GitRepoIDStore()
  disposers.push(() => store.dispose())
  const sidebar = new SidebarView(() => {}, store)
  document.body.append(sidebar.el)
  disposers.push(() => sidebar.dispose())
  await sidebar.ready
  const row = sidebar.el.querySelector('.sidebar-row--workspace')
  if (!(row instanceof HTMLElement)) throw new Error('no workspace row rendered')
  row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }))
  clickMenu('Copy Path')
}

describe('the five clipboard call sites', () => {
  it('all default to the one shared copyToClipboard, not five separate implementations', async () => {
    await triggerFileTreeDefault()
    expect(copySpy).toHaveBeenCalledWith('a.txt')
    copySpy.mockClear()

    await triggerFileViewerDefault()
    expect(copySpy).toHaveBeenCalledWith('/root/a.ts')
    copySpy.mockClear()

    triggerTerminalPaneDefault()
    expect(copySpy).toHaveBeenCalledWith('selected text')
    copySpy.mockClear()

    triggerCommandBarDefault()
    expect(copySpy).toHaveBeenCalledWith('make build')
    copySpy.mockClear()

    await triggerSidebarDefault()
    expect(copySpy).toHaveBeenCalledWith('/code/steward')
  })
})
