import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DIFF_RELOAD_DEBOUNCE_MS,
  FileViewerView,
  MARKDOWN_PREVIEW_DEBOUNCE_MS,
  SPINNER_DELAY_MS,
  type FileViewerOptions,
  type ViewerDiffEditor,
  type ViewerEditor,
} from '../../../src/renderer/fileViewer.ts'
import { DEBOUNCE_MS } from '../../../src/renderer/changedFiles.ts'
import type { DiffDisplay } from '../../../src/renderer/diffEditor.ts'
import type { DocumentBuffer, FileDocument } from '../../../src/renderer/documents.ts'
import type { DiffSide, GitDiffResult } from '../../../src/shared/gitDiff.ts'
import type { GitFileStatus, WorkspaceGitStatus } from '../../../src/shared/gitStatus.ts'
import type { FileContents, PathKind, WatchSignal, WriteResult } from '../../../src/shared/fileSystem.ts'
import type { MenuChannel } from '../../../src/shared/menu.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { TabsSnapshot } from '../../../src/shared/fileTabs.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import type { PullRequestMap } from '../../../src/shared/worktreePullRequest.ts'
import { fakeGuests } from '../helpers/fakeGuest.ts'
import { sleep, until } from '../helpers/wait.ts'
import { markdownResourceURL } from '../../../src/shared/markdownResourceURL.ts'
import { MarkdownPreviewView } from '../../../src/renderer/markdownPreview.ts'

function workspace(id = 'w1'): Workspace {
  return {
    id,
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
  }
}

/** The paths whose buffer has been disposed — in production, a Monaco model actually let go of. */
const disposedBuffers: string[] = []

/** A buffer with no Monaco behind it: happy-dom does no layout, so a real model is not the point here. */
function createBuffer(path: string, text: string): DocumentBuffer {
  let value = text
  const listeners = new Set<() => void>()
  return {
    getValue: () => value,
    setValue: (next) => {
      value = next
      for (const listener of [...listeners]) listener()
    },
    onDidChangeContent: (listener) => {
      listeners.add(listener)
      return { dispose: () => listeners.delete(listener) }
    },
    dispose: () => {
      disposedBuffers.push(path)
      listeners.clear()
    },
  }
}

/** Records what the viewer asks of the one editor it is given — and how many it asked to be built. */
class FakeEditor implements ViewerEditor {
  readonly el = document.createElement('div')
  shown: FileDocument | null = null
  disposeCount = 0

  show(target: FileDocument | null): void {
    this.shown = target
  }

  dispose(): void {
    this.disposeCount += 1
  }
}

/** Records what the viewer hands the diff editor — and, standing in for the models, what it holds. */
class FakeDiffEditor implements ViewerDiffEditor {
  readonly el = document.createElement('div')
  shown: DiffDisplay | null = null
  disposeCount = 0

  show(diff: DiffDisplay | null): void {
    this.shown = diff
  }

  dispose(): void {
    this.disposeCount += 1
  }
}

const cleanStatus: WorkspaceGitStatus = {
  repositoryRoot: '/root',
  branch: { type: 'named', name: 'main' },
  aheadCount: 0,
  behindCount: 0,
  staged: [],
  unstaged: [],
  statusUnreadable: false,
}

interface Options {
  readonly reads?: Record<string, FileContents>
  /** Answers `git:status`; called again on every diff load. */
  readonly status?: () => Promise<WorkspaceGitStatus>
  readonly diff?: (status: GitFileStatus, side: DiffSide) => Promise<GitDiffResult>
  /** Full control of the read, for the tests that need one that never resolves. */
  readonly readFn?: (path: string) => Promise<FileContents>
  readonly kinds?: Record<string, PathKind>
  readonly wordWrap?: boolean
  readonly bytes?: Record<string, Uint8Array<ArrayBuffer>>
  /** Full control of the bytes read, for the test that switches tabs before it resolves. */
  readonly bytesFn?: (path: string) => Promise<Uint8Array<ArrayBuffer> | null>
  readonly terminalFocused?: () => boolean
  readonly write?: (path: string, text: string, force: boolean) => WriteResult
  readonly pullRequests?: FileViewerOptions['pullRequests']
  readonly createGuest?: FileViewerOptions['createGuest']
  readonly previewRatio?: () => Promise<number>
}

interface Harness {
  readonly view: FileViewerView
  readonly editors: FakeEditor[]
  readonly diffEditors: FakeDiffEditor[]
  /** The word-wrap argument each editor was built with — one entry per editor, in build order. */
  readonly diffWordWraps: boolean[]
  /** Every path the store asked to read — a diff url appearing here means one reached `DocumentStore`. */
  readonly readCalls: string[]
  readonly statusCalls: string[]
  readonly commitDiffCalls: Array<[string, string, string]>
  readonly diffCalls: Array<{ status: GitFileStatus; side: DiffSide }>
  readonly wordWraps: boolean[]
  readonly closeWindowCalls: { count: number }
  readonly revealCalls: Array<[string, string]>
  readonly copiedText: string[]
  readonly bytesCalls: string[]
  readonly saves: Array<{ path: string; text: string; force: boolean }>
  readonly disposedBuffers: string[]
  readonly previewLinks: string[]
  readonly previewRatioWrites: number[]
  /** How many `files:changed` listeners the viewer holds — it must not grow with the workspace count. */
  changedListenerCount(): number
  fire(channel: MenuChannel): void
  fireChanged(workspaceID: string, signal: WatchSignal): void
}

const built: FileViewerView[] = []

function open(options: Options = {}): Harness {
  const menuHandlers = new Map<MenuChannel, Set<(checked: boolean) => void>>()
  const changedHandlers = new Set<(workspaceID: string, signal: WatchSignal) => void>()
  const editors: FakeEditor[] = []
  const diffEditors: FakeDiffEditor[] = []
  const diffWordWraps: boolean[] = []
  const readCalls: string[] = []
  const statusCalls: string[] = []
  const commitDiffCalls: Array<[string, string, string]> = []
  const diffCalls: Array<{ status: GitFileStatus; side: DiffSide }> = []
  const wordWraps: boolean[] = []
  const closeWindowCalls = { count: 0 }
  const revealCalls: Array<[string, string]> = []
  const copiedText: string[] = []
  const bytesCalls: string[] = []
  const saves: Array<{ path: string; text: string; force: boolean }> = []
  const previewLinks: string[] = []
  const previewRatioWrites: number[] = []
  disposedBuffers.length = 0

  const api: StewardApi = {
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
      markdownPreviewRatio: () => options.previewRatio?.() ?? Promise.resolve(0.5),
      setMarkdownPreviewRatio: (ratio) => {
        previewRatioWrites.push(ratio)
        return Promise.resolve()
      },
      setSplitRatio: () => Promise.resolve(),
      startCommands: () => Promise.resolve({ issue: '/implement', pullRequest: '/code-review', handover: '/handover-pickup' }),
      setStartCommands: () => Promise.resolve(),
      tasksFolder: () => Promise.resolve(''),
      setTasksFolder: () => Promise.resolve(null),
      defaultClaudeCommand: () => Promise.resolve('claude'),
      setDefaultClaudeCommand: () => Promise.resolve(),
      wordWrap: () => Promise.resolve(options.wordWrap ?? false),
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
        let set = menuHandlers.get(channel)
        if (set === undefined) {
          set = new Set()
          menuHandlers.set(channel, set)
        }
        set.add(cb)
        return () => {
          set.delete(cb)
        }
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
      onData: () => () => {},
      onExit: () => () => {},
      state: () => Promise.resolve({ running: [], attention: [], working: [], done: [], messages: {} }),
      onState: () => () => {},
    },
    files: {
      list: () => Promise.resolve({ kind: 'unavailable' }),
      enumerate: () => Promise.resolve([]),
      read: (_id, path) => {
        readCalls.push(path)
        return options.readFn?.(path) ?? Promise.resolve(options.reads?.[path] ?? { kind: 'denied' })
      },
      pathKind: (_id, path) => Promise.resolve(options.kinds?.[path] ?? 'file'),
      bytes: (_id, path) => {
        bytesCalls.push(path)
        return options.bytesFn?.(path) ?? Promise.resolve(options.bytes?.[path] ?? null)
      },
      write: (_id, path, text, writeOptions) => {
        saves.push({ path, text, force: writeOptions.force })
        return Promise.resolve(options.write?.(path, text, writeOptions.force) ?? { outcome: 'written' })
      },
      create: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      rename: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      move: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      trash: () => Promise.resolve('not implemented'),
      watch: () => {},
      unwatch: () => {},
      reveal: (id, path) => {
        revealCalls.push([id, path])
      },
      onChanged: (cb) => {
        changedHandlers.add(cb)
        return () => {
          changedHandlers.delete(cb)
        }
      },
    },
    git: {
      status: (id) => {
        statusCalls.push(id)
        return options.status?.() ?? Promise.resolve(cleanStatus)
      },
      stage: () => Promise.resolve({ ok: true }),
      unstage: () => Promise.resolve({ ok: true }),
      discard: () => Promise.resolve({ ok: true }),
      diff: (_id, status, side) => {
        diffCalls.push({ status, side })
        return options.diff?.(status, side) ?? Promise.resolve({ kind: 'empty' as const })
      },
      log: () => Promise.resolve({ commits: [], hasMore: false, upstream: null, base: null }),
      commitFiles: () => Promise.resolve(null),
      commitDiff: (id, commit, path) => {
        commitDiffCalls.push([id, commit, path])
        return Promise.resolve({ kind: 'empty' as const })
      },
      fetch: () => Promise.resolve({ ok: true }),
      pull: () => Promise.resolve({ ok: true }),
      push: () => Promise.resolve({ ok: true }),
    },
    browser: { routePullRequestLinks: () => {} },
    external: {
      openInVSCode: () => {},
      openInITerm: () => {},
      openOnGitHub: () => {}, openPullRequest: () => {}, openURL: () => {}, openPreviewLink: (url) => {
        previewLinks.push(url)
      },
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

  window.steward = api
  const view = new FileViewerView({
    createEditor: (wordWrap) => {
      wordWraps.push(wordWrap)
      const editor = new FakeEditor()
      editors.push(editor)
      return editor
    },
    createDiffEditor: (wordWrap) => {
      diffWordWraps.push(wordWrap)
      const editor = new FakeDiffEditor()
      diffEditors.push(editor)
      return editor
    },
    createBuffer,
    copyToClipboard: (text) => copiedText.push(text),
    closeWindow: () => {
      closeWindowCalls.count += 1
    },
    // Left undefined unless a test asks, so every other ⌘W test runs the real DOM predicate.
    isTerminalFocused: options.terminalFocused,
    pullRequests: options.pullRequests,
    createGuest: options.createGuest,
  })
  built.push(view)
  return {
    view,
    editors,
    diffEditors,
    diffWordWraps,
    readCalls,
    statusCalls,
    diffCalls,
    commitDiffCalls,
    wordWraps,
    closeWindowCalls,
    revealCalls,
    copiedText,
    bytesCalls,
    saves,
    disposedBuffers,
    previewLinks,
    previewRatioWrites,
    changedListenerCount: () => changedHandlers.size,
    fire: (channel) => {
      for (const handler of [...(menuHandlers.get(channel) ?? [])]) handler(false)
    },
    fireChanged: (workspaceID, signal) => {
      for (const handler of [...changedHandlers]) handler(workspaceID, signal)
    },
  }
}

/** Drains every pending microtask, including chained ones, before the next assertion. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** Real time past a `files:changed`-triggered diff reload's trailing debounce. */
function tickPastDiffDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, DIFF_RELOAD_DEBOUNCE_MS + 50))
}

function titles(view: FileViewerView): string[] {
  return [...view.el.querySelectorAll('.tab__title')].map((el) => el.textContent ?? '')
}

function textOf(view: FileViewerView, selector: string): string | null {
  return view.el.querySelector(selector)?.textContent ?? null
}

function alertButtons(view: FileViewerView): string[] {
  return [...view.el.querySelectorAll('.viewer-alert__button')].map((el) => el.textContent ?? '')
}

function click(view: FileViewerView, selector: string, label?: string): void {
  const target = [...view.el.querySelectorAll(selector)].find(
    (el) => label === undefined || el.textContent === label,
  )
  if (!(target instanceof HTMLElement)) throw new Error(`no ${selector}${label === undefined ? '' : ` "${label}"`}`)
  target.click()
}

/**
 * Edits through the buffer the store created, which is the event the store actually listens on —
 * and reaches it the way production does, from the document the viewer handed its editor.
 */
function edit(harness: Harness, text: string): void {
  const buffer = harness.editors[0]?.shown?.buffer
  if (buffer === undefined || buffer === null) throw new Error('the editor was never shown a loaded document')
  buffer.setValue(text)
}

afterEach(() => {
  for (const view of built.splice(0)) view.dispose()
  vi.useRealTimers()
  document.body.replaceChildren()
})

describe('FileViewerView routing', () => {
  it('starts on the empty state, with the tab strip still drawn', async () => {
    const h = open()
    h.view.show(workspace())
    await tick()
    expect(h.view.el.querySelector('.tab-bar')).not.toBeNull()
    expect(textOf(h.view, '.viewer-message__title')).toBe('No File Selected')
    expect(textOf(h.view, '.viewer-message__detail')).toBe('Pick a file from the browser to open it here.')
  })

  it('shows the editor for a text file, and hands it the document', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    expect(h.editors).toHaveLength(1)
    expect(h.view.el.contains(h.editors[0]?.el ?? null)).toBe(true)
    expect(h.editors[0]?.shown?.path).toBe('/root/a.ts')
  })

  it('shows the folder message when the stat says the path is a directory', async () => {
    const h = open({
      kinds: { '/root/pkg': 'directory' },
      reads: { '/root/pkg': { kind: 'nonText', extension: '' } },
    })
    h.view.show(workspace())
    h.view.open('/root/pkg')
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('Folder Selected')
    expect(textOf(h.view, '.viewer-message__detail')).toBe('pkg is a folder — pick a file to preview.')
  })

  it('quotes both sizes on the too-large notice, decodes nothing, and offers Reveal in Finder', async () => {
    const h = open({ reads: { '/root/big.bin': { kind: 'tooLarge', byteCount: 209_715_200 } } })
    h.view.show(workspace())
    h.view.open('/root/big.bin')
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('File Too Large')
    expect(textOf(h.view, '.viewer-message__detail')).toBe(
      'big.bin is 209.7 MB, over the 104.9 MB editor limit, so it isn’t opened here to avoid running out of memory.',
    )
    expect(h.bytesCalls).toEqual([])
    click(h.view, '.viewer-action')
    expect(h.revealCalls).toEqual([['w1', '/root/big.bin']])
  })

  it('offers the external hand-off for a binary it cannot draw', async () => {
    const h = open({ reads: { '/root/a.zip': { kind: 'nonText', extension: 'zip' } } })
    h.view.show(workspace())
    h.view.open('/root/a.zip')
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('Open Externally')
    click(h.view, '.viewer-action')
    expect(h.revealCalls).toEqual([['w1', '/root/a.zip']])
  })
})

describe('FileViewerView image and PDF previews', () => {
  const png = new Uint8Array([137, 80, 78, 71])

  it('draws an image from a blob url built from bytes fetched over the bridge', async () => {
    const h = open({
      reads: { '/root/a.png': { kind: 'nonText', extension: 'png' } },
      bytes: { '/root/a.png': png },
    })
    h.view.show(workspace())
    h.view.open('/root/a.png')
    await tick()
    const img = h.view.el.querySelector('img')
    expect(h.bytesCalls).toEqual(['/root/a.png'])
    expect(img?.getAttribute('src')).toMatch(/^blob:/)
    expect(img?.getAttribute('alt')).toBe('a.png')
  })

  // A raw file:// src would be blocked by the page's CSP with nothing in the console to say so.
  it('never puts a file:// url in front of the browser', async () => {
    const h = open({
      reads: { '/root/a.png': { kind: 'nonText', extension: 'png' } },
      bytes: { '/root/a.png': png },
    })
    h.view.show(workspace())
    h.view.open('/root/a.png')
    await tick()
    expect(h.view.el.innerHTML).not.toContain('file://')
  })

  it('embeds a pdf, typed so Chromium hands it to its own viewer', async () => {
    const h = open({
      reads: { '/root/a.pdf': { kind: 'nonText', extension: 'pdf' } },
      bytes: { '/root/a.pdf': new Uint8Array([37, 80, 68, 70]) },
    })
    h.view.show(workspace())
    h.view.open('/root/a.pdf')
    await tick()
    const embed = h.view.el.querySelector('embed')
    expect(embed?.getAttribute('type')).toBe('application/pdf')
    expect(embed?.getAttribute('src')).toMatch(/^blob:/)
  })

  it('revokes the blob url when it routes away', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const h = open({
      reads: {
        '/root/a.png': { kind: 'nonText', extension: 'png' },
        '/root/b.ts': { kind: 'text', text: 'x' },
      },
      bytes: { '/root/a.png': png },
    })
    h.view.show(workspace())
    h.view.open('/root/a.png')
    await tick()
    const url = h.view.el.querySelector('img')?.getAttribute('src')
    expect(revoke).not.toHaveBeenCalled()

    h.view.openPinned('/root/b.ts')
    await tick()
    expect(revoke).toHaveBeenCalledWith(url)
    revoke.mockRestore()
  })

  // The pane's own disposal has to supersede a load still in flight: otherwise the bytes resolve
  // into a detached element, mint a URL nothing will revoke, and hold the whole file for the life
  // of the window. Clicking away from a large image before it lands is the everyday route in.
  it('mints no blob url at all when the route leaves before the bytes land', async () => {
    const create = vi.spyOn(URL, 'createObjectURL')
    const pending: { resolve?: (bytes: Uint8Array<ArrayBuffer> | null) => void } = {}
    const h = open({
      reads: {
        '/root/a.png': { kind: 'nonText', extension: 'png' },
        '/root/b.ts': { kind: 'text', text: 'x' },
      },
      bytesFn: () =>
        new Promise<Uint8Array<ArrayBuffer> | null>((resolve) => {
          pending.resolve = resolve
        }),
    })
    h.view.show(workspace())
    h.view.open('/root/a.png')
    await tick()
    expect(h.bytesCalls).toEqual(['/root/a.png'])
    expect(create).not.toHaveBeenCalled()

    h.view.openPinned('/root/b.ts')
    await tick()
    pending.resolve?.(png)
    await tick()

    expect(create).not.toHaveBeenCalled()
    expect(h.view.el.querySelector('img')).toBeNull()
    create.mockRestore()
  })

  it('shows the unreadable notice, with its button, when the bytes come back null', async () => {
    const h = open({
      reads: {
        '/root/a.png': { kind: 'nonText', extension: 'png' },
        '/root/b.ts': { kind: 'text', text: 'x' },
      },
    })
    h.view.show(workspace())
    h.view.open('/root/a.png')
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('Can’t Read This File')
    click(h.view, '.viewer-action')
    expect(h.revealCalls).toEqual([['w1', '/root/a.png']])

    // The notice replaced the pane's own element, so the pane has to take the notice away with it.
    h.view.openPinned('/root/b.ts')
    await tick()
    expect(h.view.el.querySelector('.viewer-message__title')).toBeNull()
  })

  it('revokes the blob url on dispose', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const h = open({
      reads: { '/root/a.png': { kind: 'nonText', extension: 'png' } },
      bytes: { '/root/a.png': png },
    })
    h.view.show(workspace())
    h.view.open('/root/a.png')
    await tick()
    const url = h.view.el.querySelector('img')?.getAttribute('src')

    h.view.dispose()
    expect(revoke).toHaveBeenCalledWith(url)
    revoke.mockRestore()
  })

  it('hides the editor on a non-text branch but never disposes it', async () => {
    const h = open({
      reads: {
        '/root/a.ts': { kind: 'text', text: 'one' },
        '/root/a.png': { kind: 'nonText', extension: 'png' },
      },
      bytes: { '/root/a.png': png },
    })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    const editor = h.editors[0]
    expect(editor).toBeDefined()

    h.view.openPinned('/root/a.png')
    await tick()
    expect(h.view.el.contains(editor?.el ?? null)).toBe(false)
    expect(editor?.disposeCount).toBe(0)

    h.view.open('/root/a.ts')
    await tick()
    // The same instance came back — a second one would mean the caret and scroll were thrown away.
    expect(h.editors).toHaveLength(1)
    expect(h.view.el.contains(editor?.el ?? null)).toBe(true)
  })

  // Closing the tab disposes its Monaco model, so an editor still pointed at it would be holding a
  // disposed one. It lets go on the way off the text branch instead.
  it('points the editor at nothing while a non-text branch is showing', async () => {
    const h = open({
      reads: {
        '/root/a.ts': { kind: 'text', text: 'one' },
        '/root/a.png': { kind: 'nonText', extension: 'png' },
      },
      bytes: { '/root/a.png': png },
    })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    expect(h.editors[0]?.shown?.path).toBe('/root/a.ts')

    h.view.openPinned('/root/a.png')
    await tick()
    expect(h.editors[0]?.shown).toBeNull()
  })
})

describe('FileViewerView loading', () => {
  it('shows nothing for 400 ms, then a spinner', async () => {
    vi.useFakeTimers()
    const pending: { resolve?: (contents: FileContents) => void } = {}
    const h = open({
      readFn: () =>
        new Promise<FileContents>((resolve) => {
          pending.resolve = resolve
        }),
    })
    h.view.show(workspace())
    h.view.open('/root/slow.ts')
    await vi.advanceTimersByTimeAsync(0)

    expect(h.view.el.querySelector('.viewer-loading')).not.toBeNull()
    expect(h.view.el.querySelector('.viewer-spinner')).toBeNull()

    await vi.advanceTimersByTimeAsync(SPINNER_DELAY_MS - 1)
    expect(h.view.el.querySelector('.viewer-spinner')).toBeNull()

    await vi.advanceTimersByTimeAsync(1)
    expect(h.view.el.querySelector('.viewer-spinner')).not.toBeNull()

    pending.resolve?.({ kind: 'text', text: 'done' })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.view.el.querySelector('.viewer-loading')).toBeNull()
  })

  // A change signal re-renders while a file is still loading. Rebuilding the pane there would
  // restart the delay every time, so a spinner would never appear while anything else churned.
  it('keeps the delay running across a re-render that stays on the loading branch', async () => {
    vi.useFakeTimers()
    const h = open({ readFn: () => new Promise<FileContents>(() => undefined) })
    h.view.show(workspace())
    h.view.open('/root/slow.ts')
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(SPINNER_DELAY_MS - 50)
    h.fireChanged('w1', { paths: ['/root/other.ts'], treeChanged: false, statusChanged: true, refsChanged: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.view.el.querySelector('.viewer-spinner')).toBeNull()

    await vi.advanceTimersByTimeAsync(50)
    expect(h.view.el.querySelector('.viewer-spinner')).not.toBeNull()
  })

  it('drops the pending spinner when the pane goes away', async () => {
    vi.useFakeTimers()
    const h = open({ readFn: () => new Promise<FileContents>(() => undefined) })
    h.view.show(workspace())
    h.view.open('/root/slow.ts')
    await vi.advanceTimersByTimeAsync(0)
    const pane = h.view.el.querySelector('.viewer-loading')

    h.view.dispose()
    await vi.advanceTimersByTimeAsync(SPINNER_DELAY_MS)
    expect(pane?.querySelector('.viewer-spinner')).toBeNull()
  })
})

describe('FileViewerView live stat', () => {
  it('falls to the empty state when the open file is deleted', async () => {
    const kinds: Record<string, PathKind> = { '/root/a.ts': 'file' }
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } }, kinds })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    expect(h.view.el.querySelector('.viewer-message__title')).toBeNull()

    kinds['/root/a.ts'] = 'missing'
    h.fireChanged('w1', { paths: ['/root/a.ts'], treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('No File Selected')
    // The tab is still open — it is the preview that fell away.
    expect(titles(h.view)).toEqual(['a.ts'])
  })

  it('ignores a change signal for another workspace', async () => {
    const kinds: Record<string, PathKind> = { '/root/a.ts': 'file' }
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } }, kinds })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()

    kinds['/root/a.ts'] = 'missing'
    h.fireChanged('other', { paths: ['/root/a.ts'], treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    expect(h.view.el.querySelector('.viewer-message__title')).toBeNull()
  })

  it('does not carry one tab’s stat over to the next', async () => {
    const kinds: Record<string, PathKind> = { '/root/a.ts': 'file', '/root/gone.ts': 'missing' }
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'one' }, '/root/gone.ts': { kind: 'text', text: 'two' } },
      kinds,
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    expect(h.view.el.querySelector('.viewer-message__title')).toBeNull()

    h.view.openPinned('/root/gone.ts')
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('No File Selected')
  })
})

describe('FileViewerView tab strip', () => {
  it('marks the preview tab and pins it on a double click', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    expect(h.view.el.querySelector('.tab')?.classList.contains('tab--preview')).toBe(true)

    h.view.openPinned('/root/a.ts')
    await tick()
    expect(h.view.el.querySelector('.tab')?.classList.contains('tab--preview')).toBe(false)
  })

  it('shows a dot only while the document is dirty', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    expect(h.view.el.querySelector('.tab__dot')).toBeNull()

    edit(h, 'one\n')
    await tick()
    expect(h.view.el.querySelector('.tab__dot')).not.toBeNull()

    edit(h, 'one')
    await tick()
    expect(h.view.el.querySelector('.tab__dot')).toBeNull()
  })

  it('disambiguates two tabs that share a base name', async () => {
    const h = open({
      reads: {
        '/root/one/index.ts': { kind: 'text', text: 'a' },
        '/root/two/index.ts': { kind: 'text', text: 'b' },
      },
    })
    h.view.show(workspace())
    h.view.openPinned('/root/one/index.ts')
    h.view.openPinned('/root/two/index.ts')
    await tick()
    expect(titles(h.view)).toEqual(['index.ts — one', 'index.ts — two'])
  })

  it('closes a clean tab from its close button', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    click(h.view, '.tab__close')
    await tick()
    expect(titles(h.view)).toEqual([])
  })

  it('lets go of the buffer of the preview it displaces, rather than keeping every previewed file for the session', async () => {
    // `forget` is the only thing that disposes a Monaco model, and the store outlives every
    // workspace switch — so without this every file ever single-clicked stays in memory.
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'a' }, '/root/b.ts': { kind: 'text', text: 'b' } },
    })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    expect(h.disposedBuffers).toEqual([])

    h.view.open('/root/b.ts')
    await tick()
    expect(h.disposedBuffers).toEqual(['/root/a.ts'])
  })

  it('replays a persisted tab set only into the workspace it was read for', async () => {
    // The read that produced the snapshot is asynchronous: one landing after a switch would open
    // the previous workspace's files in this one.
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show(workspace('w1'))
    h.view.show(workspace('w2'))
    h.view.restore('w1', { openFiles: [{ url: '/root/a.ts', isPreview: false }], activeURL: '/root/a.ts' })
    await tick()

    expect(titles(h.view)).toEqual([])
  })

  it('drops the previous workspace’s tabs on a switch', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    h.view.show(workspace('w2'))
    await tick()
    expect(titles(h.view)).toEqual([])
  })
})

describe('FileViewerView change signals', () => {
  /** Opens one pinned tab in each of `ids`, recording every read the stores make. */
  async function withStores(ids: string[]): Promise<{ h: Harness; reads: string[] }> {
    const reads: string[] = []
    const h = open({
      readFn: (path) => {
        reads.push(path)
        return Promise.resolve({ kind: 'text', text: 'x' })
      },
    })
    for (const id of ids) {
      h.view.show(workspace(id))
      h.view.openPinned(`/root/${id}.ts`)
      await tick()
    }
    reads.length = 0
    return { h, reads }
  }

  it('reconciles the store the signal names, and only that one, even when it is not the workspace on screen', async () => {
    const { h, reads } = await withStores(['w1', 'w2'])

    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()
    expect(reads).toEqual(['/root/w1.ts'])

    h.fireChanged('w2', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()
    expect(reads).toEqual(['/root/w1.ts', '/root/w2.ts'])
  })

  // Only the workspace on screen is watched, so an edit made while another one was showing sends no signal.
  it('re-reads a returning workspace’s tabs, picking up an edit made while it was away', async () => {
    const disk = new Map([['/root/w1.ts', 'before']])
    const h = open({ readFn: (path) => Promise.resolve({ kind: 'text', text: disk.get(path) ?? '' }) })
    h.view.show(workspace('w1'))
    h.view.openPinned('/root/w1.ts')
    await tick()
    h.view.show(workspace('w2'))

    disk.set('/root/w1.ts', 'after')
    h.view.show(workspace('w1'))
    h.view.openPinned('/root/w1.ts')
    await tick()

    expect(h.editors[0]?.shown?.text).toBe('after')
  })

  it('holds one listener however many workspaces it has stores for', async () => {
    // A subscription per store would add one `ipcRenderer` listener per workspace ever visited and
    // fan every batch out across all of them (Node's default max is 10).
    const { h } = await withStores(['w1', 'w2', 'w3', 'w4'])

    expect(h.changedListenerCount()).toBe(1)
  })

  it('gives the listener back when it is disposed', async () => {
    // Asserting only that a signal after `dispose` reloads nothing would pass with the
    // unsubscribe deleted: `dispose` empties the store map too, so the dispatch finds no store.
    const { h, reads } = await withStores(['w1'])
    h.view.dispose()

    expect(h.changedListenerCount()).toBe(0)

    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()
    expect(reads).toEqual([])
  })
})

describe('FileViewerView ⌘W', () => {
  it('closes tabs one at a time, and only closes the window once there are none', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'a' }, '/root/b.ts': { kind: 'text', text: 'b' } },
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    h.view.openPinned('/root/b.ts')
    await tick()
    expect(titles(h.view)).toHaveLength(2)

    h.fire('menu:closeTab')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts'])
    expect(h.closeWindowCalls.count).toBe(0)

    // The press right after a close lands on neutral focus; refusing it there would close the
    // window with a tab still open.
    h.fire('menu:closeTab')
    await tick()
    expect(titles(h.view)).toEqual([])
    expect(h.closeWindowCalls.count).toBe(0)

    h.fire('menu:closeTab')
    await tick()
    expect(h.closeWindowCalls.count).toBe(1)
  })

  it('closes the window when there was never a tab', async () => {
    const h = open()
    h.view.show(workspace())
    await tick()
    h.fire('menu:closeTab')
    expect(h.closeWindowCalls.count).toBe(1)
  })

  // A ⌘W typed in the claude pane must not close a file tab in a column the reader is not even
  // looking at; it falls through to closing the window rather than doing nothing.
  it('closes the window instead of a tab while a terminal holds focus', async () => {
    let inTerminal = true
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'a' } },
      terminalFocused: () => inTerminal,
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()

    h.fire('menu:closeTab')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts'])
    expect(h.closeWindowCalls.count).toBe(1)

    inTerminal = false
    h.fire('menu:closeTab')
    await tick()
    expect(titles(h.view)).toEqual([])
    expect(h.closeWindowCalls.count).toBe(1)
  })

  // The default predicate reads the real focus, and the subtle half of the rule is that it admits
  // *neutral* focus: after a close, activeElement is body, which is not inside a terminal.
  it('reads the gate off the DOM by default, admitting neutral focus', async () => {
    const terminal = document.createElement('div')
    terminal.className = 'terminal-pane'
    const input = document.createElement('textarea')
    terminal.append(input)
    document.body.append(terminal)

    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    document.body.append(h.view.el)
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()

    input.focus()
    h.fire('menu:closeTab')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts'])
    expect(h.closeWindowCalls.count).toBe(1)

    input.blur()
    h.fire('menu:closeTab')
    await tick()
    expect(titles(h.view)).toEqual([])
    expect(h.closeWindowCalls.count).toBe(1)
  })

  it('asks rather than closing when the active tab is dirty, and does not close the window', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')
    await tick()

    h.fire('menu:closeTab')
    await tick()
    expect(alertButtons(h.view)).toEqual(['Save', 'Don’t Save', 'Cancel'])
    expect(titles(h.view)).toEqual(['a.ts'])
    expect(h.closeWindowCalls.count).toBe(0)

    // A second press while the alert is up must not slip past it to the window either.
    h.fire('menu:closeTab')
    await tick()
    expect(h.closeWindowCalls.count).toBe(0)
  })
})

describe('FileViewerView saving', () => {
  it('saves the active file when the ⌘S menu item fires', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'one\ntwo')

    h.fire('menu:save')
    await tick()
    expect(h.saves).toEqual([{ path: '/root/a.ts', text: 'one\ntwo', force: false }])
    expect(h.view.el.querySelector('.tab__dot')).toBeNull()
  })

  it('asks before overwriting a file that changed on disk', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'one' } },
      write: (_path, _text, force) => (force ? { outcome: 'written' } : { outcome: 'conflict' }),
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')

    h.fire('menu:save')
    await tick()
    expect(textOf(h.view, '.viewer-alert__title')).toBe('“a.ts” changed on disk')
    expect(alertButtons(h.view)).toEqual(['Overwrite', 'Keep Disk Version', 'Cancel'])

    click(h.view, '.viewer-alert__button', 'Overwrite')
    await tick()
    expect(h.saves.at(-1)).toEqual({ path: '/root/a.ts', text: 'mine', force: true })
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
    expect(h.view.el.querySelector('.tab__dot')).toBeNull()
  })

  it('takes the disk version when the conflict alert says to', async () => {
    const reads: Record<string, FileContents> = { '/root/a.ts': { kind: 'text', text: 'one' } }
    const h = open({ reads, write: () => ({ outcome: 'conflict' }) })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')

    h.fire('menu:save')
    await tick()
    reads['/root/a.ts'] = { kind: 'text', text: 'theirs' }
    click(h.view, '.viewer-alert__button', 'Keep Disk Version')
    await tick()
    expect(h.editors[0]?.shown?.text).toBe('theirs')
    expect(h.view.el.querySelector('.tab__dot')).toBeNull()
    expect(h.saves).toHaveLength(1)
  })

  it('leaves everything alone when the conflict alert is cancelled', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'one' } },
      write: () => ({ outcome: 'conflict' }),
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')

    h.fire('menu:save')
    await tick()
    click(h.view, '.viewer-alert__button', 'Cancel')
    await tick()
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
    expect(h.view.el.querySelector('.tab__dot')).not.toBeNull()
    expect(h.saves).toHaveLength(1)
  })

  it('leaves the tab open and dirty when the write fails, and says why', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'one' } },
      write: () => ({ outcome: 'failed', message: 'Read-only file system.' }),
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')

    h.fire('menu:save')
    await tick()
    expect(textOf(h.view, '.viewer-alert__title')).toBe('Couldn’t save “a.ts”')
    expect(textOf(h.view, '.viewer-alert__message')).toBe(
      'Read-only file system. Your changes are still here, so you can fix the problem and save again.',
    )
    expect(alertButtons(h.view)).toEqual(['OK'])

    click(h.view, '.viewer-alert__button', 'OK')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts'])
    expect(h.view.el.querySelector('.tab__dot')).not.toBeNull()
    expect(h.saves).toHaveLength(1)
  })

  it('asks before closing a dirty tab, and Don’t Save drops the edits', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')
    await tick()

    click(h.view, '.tab__close')
    await tick()
    expect(textOf(h.view, '.viewer-alert__title')).toBe('Do you want to save the changes you made to a.ts?')
    expect(alertButtons(h.view)).toEqual(['Save', 'Don’t Save', 'Cancel'])

    click(h.view, '.viewer-alert__button', 'Don’t Save')
    await tick()
    expect(titles(h.view)).toEqual([])
    expect(h.saves).toEqual([])
  })

  it('ignores ⌘S while an alert is up, rather than replacing the alert the close machine is waiting on', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'one' } },
      write: () => ({ outcome: 'failed', message: 'disk full' }),
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')
    await tick()
    click(h.view, '.tab__close')
    await tick()

    h.fire('menu:save')
    await tick()

    expect(h.saves).toEqual([])
    expect(alertButtons(h.view)).toEqual(['Save', 'Don’t Save', 'Cancel'])
  })

  it('saves and then closes when the close alert says Save', async () => {
    const h = open({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')
    await tick()

    click(h.view, '.tab__close')
    await tick()
    click(h.view, '.viewer-alert__button', 'Save')
    await tick()
    expect(h.saves).toEqual([{ path: '/root/a.ts', text: 'mine', force: false }])
    expect(titles(h.view)).toEqual([])
  })

  // Close All is the bulk queue's only caller. It closes every clean tab at once and then asks
  // about the dirty ones one at a time, re-checking each on the way.
  it('closes the clean tabs at once and prompts for each dirty one in turn', async () => {
    const h = open({
      reads: {
        '/root/a.ts': { kind: 'text', text: 'a' },
        '/root/b.ts': { kind: 'text', text: 'b' },
        '/root/c.ts': { kind: 'text', text: 'c' },
      },
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    h.view.openPinned('/root/b.ts')
    h.view.openPinned('/root/c.ts')
    await tick()
    // b and c are edited; a stays clean. The editor only ever holds the active document, so each
    // is dirtied while it is the one showing.
    edit(h, 'c edited')
    h.view.openPinned('/root/b.ts')
    await tick()
    edit(h, 'b edited')
    await tick()

    const bTab = [...h.view.el.querySelectorAll('.tab')].find((el) => el.getAttribute('data-path') === '/root/b.ts')
    bTab?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const closeAll = [...document.querySelectorAll('.file-tree-menu__item')].find(
      (el) => el.textContent === 'Close All',
    )
    if (!(closeAll instanceof HTMLElement)) throw new Error('no Close All')
    closeAll.click()
    await tick()

    // The clean tab is gone already; the first dirty one is being asked about.
    expect(titles(h.view)).toEqual(['b.ts', 'c.ts'])
    expect(textOf(h.view, '.viewer-alert__title')).toBe('Do you want to save the changes you made to b.ts?')

    click(h.view, '.viewer-alert__button', 'Don’t Save')
    await tick()
    expect(textOf(h.view, '.viewer-alert__title')).toBe('Do you want to save the changes you made to c.ts?')

    click(h.view, '.viewer-alert__button', 'Don’t Save')
    await tick()
    expect(titles(h.view)).toEqual([])
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
  })

  it('stops the whole bulk close on one Cancel', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'a' }, '/root/b.ts': { kind: 'text', text: 'b' } },
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'a edited')
    h.view.openPinned('/root/b.ts')
    await tick()
    edit(h, 'b edited')
    await tick()

    const aTab = [...h.view.el.querySelectorAll('.tab')].find((el) => el.getAttribute('data-path') === '/root/a.ts')
    aTab?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const closeAll = [...document.querySelectorAll('.file-tree-menu__item')].find(
      (el) => el.textContent === 'Close All',
    )
    if (!(closeAll instanceof HTMLElement)) throw new Error('no Close All')
    closeAll.click()
    await tick()

    click(h.view, '.viewer-alert__button', 'Cancel')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts', 'b.ts'])
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
  })

  it('closes the tab when the close-path conflict alert keeps the disk version', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'one' } },
      write: () => ({ outcome: 'conflict' }),
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')
    await tick()

    click(h.view, '.tab__close')
    await tick()
    click(h.view, '.viewer-alert__button', 'Save')
    await tick()
    click(h.view, '.viewer-alert__button', 'Keep Disk Version')
    await tick()
    expect(titles(h.view)).toEqual([])
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
  })

  // The close path's own conflict goes to a second alert, not the failure one, and one Cancel
  // there stops the whole close.
  it('raises the conflict alert from a dirty close, and Escape cancels it', async () => {
    const h = open({
      reads: { '/root/a.ts': { kind: 'text', text: 'one' } },
      write: () => ({ outcome: 'conflict' }),
    })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'mine')
    await tick()

    click(h.view, '.tab__close')
    await tick()
    click(h.view, '.viewer-alert__button', 'Save')
    await tick()
    expect(textOf(h.view, '.viewer-alert__title')).toBe('“a.ts” changed on disk')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await tick()
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
    expect(titles(h.view)).toEqual(['a.ts'])
  })
})

describe('FileViewerView word wrap', () => {
  it('mounts the editor with the persisted setting, not a literal', async () => {
    const h = open({ wordWrap: true, reads: { '/root/a.ts': { kind: 'text', text: 'x' } } })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    expect(h.wordWraps).toEqual([true])
    // The diff pane reads the same app-wide setting, not a constant.
    expect(h.diffWordWraps).toEqual([true])
  })

  it('passes the setting through when it is off, too', async () => {
    const h = open({ wordWrap: false, reads: { '/root/a.ts': { kind: 'text', text: 'x' } } })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    await tick()
    expect(h.wordWraps).toEqual([false])
    expect(h.diffWordWraps).toEqual([false])
  })
})

function entry(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'src/a.ts', originalPath: null, pathIsValid: true, ...overrides }
}

function statusWith(side: 'staged' | 'unstaged', entries: GitFileStatus[]): WorkspaceGitStatus {
  return { ...cleanStatus, staged: side === 'staged' ? entries : [], unstaged: side === 'unstaged' ? entries : [] }
}

const loadedDiff: GitDiffResult = {
  kind: 'diff',
  original: { title: 'HEAD', text: 'old' },
  modified: { title: 'index', text: 'new' },
}

/** A promise the test resolves by hand, for the reads that have to be caught in flight. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

const oneUnstaged = () => Promise.resolve(statusWith('unstaged', [entry()]))

describe('FileViewerView diff tabs', () => {
  it('opens a commit diff as one tab, read through commitDiff with no status read', async () => {
    const hash = 'a'.repeat(40)
    const h = open({})
    h.view.show(workspace())
    h.view.openCommitDiff(hash, 'a.ts')
    await tick()

    expect(titles(h.view)).toEqual([`a.ts (${hash.slice(0, 7)})`])
    expect(h.commitDiffCalls).toEqual([['w1', hash, 'a.ts']])
    expect(h.diffCalls).toEqual([])
    expect(h.statusCalls).toEqual([])
  })

  it('does not re-read a commit diff on a change batch', async () => {
    vi.useFakeTimers()
    const hash = 'a'.repeat(40)
    const h = open({})
    h.view.show(workspace())
    h.view.openCommitDiff(hash, 'a.ts')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.commitDiffCalls).toHaveLength(1)

    h.fireChanged('w1', { paths: ['/root/other.ts'], treeChanged: false, statusChanged: true, refsChanged: false })
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.commitDiffCalls).toHaveLength(1)
  })

  it('opens a diff as its own tab, titled with the side, without opening a document for it', async () => {
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()

    expect(titles(h.view)).toEqual(['a.ts (unstaged)'])
    // A diff url reaching `DocumentStore` would show up here as a read of a path that is not one.
    expect(h.readCalls).toEqual([])
    expect(h.diffEditors[0]?.shown).toEqual({
      workspaceID: 'w1',
      path: 'src/a.ts',
      source: 'unstaged',
      original: { title: 'HEAD', text: 'old' },
      modified: { title: 'index', text: 'new' },
    })

    h.fire('menu:save')
    await tick()
    expect(h.saves).toEqual([])
  })

  // Copy Path on a diff tab used to put the tab's raw
  // `steward-diff:` key on the clipboard — silently wrong rather than inert, since it looks like a
  // path. It must resolve to the real file path, the same way `absolutePathFor` already does for a
  // renamed-tab close.
  it('Copy Path on a diff tab copies the real file path, not the steward-diff: url', async () => {
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()

    const tab = h.view.el.querySelector('.tab')
    tab?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const copyPath = [...document.querySelectorAll('.file-tree-menu__item')].find(
      (el) => el.textContent === 'Copy Path',
    )
    if (!(copyPath instanceof HTMLElement)) throw new Error('no Copy Path')
    copyPath.click()

    expect(h.copiedText).toEqual(['/root/src/a.ts'])
  })

  it('shows the loading pane until the read lands, and the editor after', async () => {
    const pending = deferred<GitDiffResult>()
    const h = open({ status: oneUnstaged, diff: () => pending.promise })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()

    expect(h.view.el.querySelector('.viewer-loading')).not.toBeNull()
    expect(h.diffEditors[0]?.shown).toBeNull()

    pending.resolve(loadedDiff)
    await tick()
    expect(h.view.el.querySelector('.viewer-loading')).toBeNull()
    expect(h.diffEditors[0]?.shown?.modified.text).toBe('new')
  })

  /**
   * `DiffPane.swift:91-94`: git rewrites `.git/` on every operation, so a reset here would blank the
   * pane on each one. The previous diff stays up until the new read returns.
   */
  it('keeps the diff on screen while a files:changed reload runs', async () => {
    const second = deferred<GitDiffResult>()
    let call = 0
    const h = open({
      status: oneUnstaged,
      diff: () => (call++ === 0 ? Promise.resolve(loadedDiff) : second.promise),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()

    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tickPastDiffDebounce()
    expect(h.view.el.querySelector('.viewer-loading')).toBeNull()
    expect(h.diffEditors[0]?.shown?.original.text).toBe('old')

    second.resolve({ ...loadedDiff, original: { title: 'HEAD', text: 'older' } })
    await tick()
    expect(h.diffEditors[0]?.shown?.original.text).toBe('older')
  })

  // Git rewrites `.git/` on every operation, so a burst of `files:changed` — a rebase,
  // say — must not spend a `git status` (and a `git diff`) per signal on an open diff.
  it('coalesces a files:changed burst on an open diff into one reload', async () => {
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.statusCalls).toEqual(['w1'])

    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tickPastDiffDebounce()

    expect(h.statusCalls).toEqual(['w1', 'w1'])
  })

  // The comment on DIFF_RELOAD_DEBOUNCE_MS claims it matches changedFiles.ts's DEBOUNCE_MS —
  // a genuine cross-module pin, not the constant compared to itself.
  it('matches changedFiles.ts\'s own debounce constant', () => {
    expect(DIFF_RELOAD_DEBOUNCE_MS).toBe(DEBOUNCE_MS)
  })

  it('dispose() during the debounce window cancels the pending reload', async () => {
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.statusCalls).toEqual(['w1'])

    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    h.view.dispose()
    await tickPastDiffDebounce()

    expect(h.statusCalls).toEqual(['w1'])
  })

  /** The other half of the same rule: a different source is a different diff, so it starts empty. */
  it('resets to the loading pane when the side changes', async () => {
    const staged = deferred<GitDiffResult>()
    const h = open({
      status: () => Promise.resolve({ ...cleanStatus, staged: [entry()], unstaged: [entry()] }),
      diff: (_status, side) => (side === 'staged' ? staged.promise : Promise.resolve(loadedDiff)),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.diffEditors[0]?.shown?.original.text).toBe('old')

    h.view.openDiff('src/a.ts', 'staged')
    await tick()
    expect(h.view.el.querySelector('.viewer-loading')).not.toBeNull()
    expect(h.diffEditors[0]?.shown).toBeNull()
    expect(titles(h.view)).toEqual(['a.ts (staged)'])
  })

  it('resets when the file changes too', async () => {
    const other = deferred<GitDiffResult>()
    const h = open({
      status: () => Promise.resolve(statusWith('unstaged', [entry(), entry({ path: 'src/b.ts' })])),
      diff: (status) => (status.path === 'src/b.ts' ? other.promise : Promise.resolve(loadedDiff)),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    h.view.openDiff('src/b.ts', 'unstaged')
    await tick()

    expect(h.view.el.querySelector('.viewer-loading')).not.toBeNull()
    expect(h.diffEditors[0]?.shown).toBeNull()
  })

  /**
   * The tab carries only a path and a side, so the entry handed to `git:diff` comes
   * from a fresh status read every time — a remembered one would still say "modified" after the file
   * was renamed, and its stale `originalPath` would read the wrong blob.
   */
  it('looks the status entry up again on every load', async () => {
    let renamed = false
    const h = open({
      status: () =>
        Promise.resolve(
          statusWith('unstaged', [
            renamed ? entry({ kind: 'renamed', originalPath: 'src/was.ts' }) : entry(),
          ]),
        ),
      diff: () => Promise.resolve(loadedDiff),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.diffCalls).toEqual([{ status: entry(), side: 'unstaged' }])

    renamed = true
    h.fireChanged('w1', { paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tickPastDiffDebounce()
    expect(h.statusCalls).toEqual(['w1', 'w1'])
    expect(h.diffCalls[1]?.status).toEqual(entry({ kind: 'renamed', originalPath: 'src/was.ts' }))
  })

  it('passes the side the tab names, not the side the entry happens to sit on', async () => {
    const h = open({ status: () => Promise.resolve(statusWith('staged', [entry()])) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'staged')
    await tick()
    expect(h.diffCalls[0]?.side).toBe('staged')
  })

  it('shows the no-changes state, and asks for no diff, once the path leaves that side', async () => {
    const h = open({ status: () => Promise.resolve(statusWith('unstaged', [])) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()

    expect(textOf(h.view, '.viewer-message__title')).toBe('No Changes')
    expect(textOf(h.view, '.viewer-message__detail')).toBe('a.ts has no unstaged changes.')
    expect(h.diffCalls).toEqual([])
  })

  it('says which side has no changes', async () => {
    const h = open({ status: () => Promise.resolve(statusWith('unstaged', [entry()])) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'staged')
    await tick()
    expect(textOf(h.view, '.viewer-message__detail')).toBe('a.ts has no staged changes.')
  })

  /** A failed status read reports empty groups too, so reading it as "no changes" would be a lie. */
  it('reports a failure rather than a clean side when the status read itself failed', async () => {
    const h = open({ status: () => Promise.resolve({ ...cleanStatus, statusUnreadable: true }) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('Diff Unavailable')
  })

  it('shows git’s own message when the diff fails, not a generic one', async () => {
    const h = open({
      status: oneUnstaged,
      diff: () => Promise.resolve({ kind: 'error', message: 'fatal: bad object HEAD' }),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(textOf(h.view, '.viewer-message__title')).toBe('Diff Unavailable')
    expect(textOf(h.view, '.viewer-message__detail')).toBe('fatal: bad object HEAD')
  })

  it('names the file in the binary and too-large states', async () => {
    const binary = open({ status: oneUnstaged, diff: () => Promise.resolve({ kind: 'binary' }) })
    binary.view.show(workspace())
    binary.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(textOf(binary.view, '.viewer-message__title')).toBe('Binary File')
    expect(textOf(binary.view, '.viewer-message__detail')).toContain('a.ts')

    const big = open({ status: oneUnstaged, diff: () => Promise.resolve({ kind: 'tooLarge' }) })
    big.view.show(workspace())
    big.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(textOf(big.view, '.viewer-message__title')).toBe('Diff Too Large')
  })

  it('closes without a prompt — a diff is never dirty — and lets the models go', async () => {
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.diffEditors[0]?.shown).not.toBeNull()

    click(h.view, '.tab__close')
    await tick()
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
    expect(titles(h.view)).toEqual([])
    expect(h.diffEditors[0]?.shown).toBeNull()
  })

  it('lets the models go when a file tab takes over, and gets them back on the way in again', async () => {
    const h = open({
      status: oneUnstaged,
      diff: () => Promise.resolve(loadedDiff),
      reads: { '/root/b.ts': { kind: 'text', text: 'x' } },
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    h.view.openPinned('/root/b.ts')
    await tick()
    expect(h.diffEditors[0]?.shown).toBeNull()

    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.diffEditors[0]?.shown?.original.text).toBe('old')
  })

  it('lets them go on a workspace switch, and disposes the editor with the view', async () => {
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()

    h.view.show(workspace('w2'))
    await tick()
    expect(h.diffEditors[0]?.shown).toBeNull()

    h.view.dispose()
    expect(h.diffEditors[0]?.disposeCount).toBe(1)
  })

  // `snapshot` drops diff tabs, so one in a stored set was hand-written; opening a document for it
  // would read a path that does not exist.
  it('never opens a document for a diff url a restore hands it', async () => {
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.restore('w1', {
      openFiles: [{ url: 'steward-diff:staged:src/a.ts', isPreview: false }],
      activeURL: null,
    })
    await tick()
    expect(h.readCalls).toEqual([])
  })

  it('reports no diff tab to the tab persistence', async () => {
    const snapshots: TabsSnapshot[] = []
    const h = open({ status: oneUnstaged, diff: () => Promise.resolve(loadedDiff) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    snapshots.push(h.view.tabsSnapshot())
    expect(snapshots[0]).toEqual({ openFiles: [], activeURL: null })
  })
})

describe('FileViewerView diff reads that land too late', () => {
  /**
   * Without the guard, the first tab's texts are written into `diffResult` and drawn under the
   * second tab's url — a diff tab showing another file's diff, silently.
   */
  it('drops a diff read that resolves after the tab moved on', async () => {
    const first = deferred<GitDiffResult>()
    const second = deferred<GitDiffResult>()
    const h = open({
      status: () => Promise.resolve(statusWith('unstaged', [entry(), entry({ path: 'src/b.ts' })])),
      diff: (status) => (status.path === 'src/a.ts' ? first.promise : second.promise),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    h.view.openDiff('src/b.ts', 'unstaged')
    await tick()

    first.resolve(loadedDiff)
    await tick()
    expect(h.view.el.querySelector('.viewer-loading')).not.toBeNull()
    expect(h.diffEditors[0]?.shown).toBeNull()

    second.resolve({ ...loadedDiff, modified: { title: 'worktree', text: 'b' } })
    await tick()
    expect(h.diffEditors[0]?.shown?.path).toBe('src/b.ts')
    expect(h.diffEditors[0]?.shown?.modified.text).toBe('b')
  })

  /** The same race one await earlier: a status that lands late must not go on to ask for its diff. */
  it('drops a status read that resolves after the tab moved on', async () => {
    const first = deferred<WorkspaceGitStatus>()
    let call = 0
    const h = open({
      status: () =>
        call++ === 0 ? first.promise : Promise.resolve(statusWith('unstaged', [entry({ path: 'src/b.ts' })])),
      diff: () => Promise.resolve(loadedDiff),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    h.view.openDiff('src/b.ts', 'unstaged')
    await tick()
    expect(h.diffCalls.map((call) => call.status.path)).toEqual(['src/b.ts'])

    first.resolve(statusWith('unstaged', [entry()]))
    await tick()
    expect(h.diffCalls.map((call) => call.status.path)).toEqual(['src/b.ts'])
  })

  /**
   * Re-entering a diff tab is a change of source, so it starts from the loading state. Without it
   * the pane flashes a diff that may be minutes old, or already committed, with no spinner.
   */
  it('starts from the loading state when a diff tab is re-entered', async () => {
    const second = deferred<GitDiffResult>()
    let call = 0
    const h = open({
      status: oneUnstaged,
      diff: () => (call++ === 0 ? Promise.resolve(loadedDiff) : second.promise),
      reads: { '/root/b.ts': { kind: 'text', text: 'x' } },
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    h.view.openPinned('/root/b.ts')
    await tick()

    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.view.el.querySelector('.viewer-loading')).not.toBeNull()
    expect(h.diffEditors[0]?.shown).toBeNull()

    second.resolve({ ...loadedDiff, original: { title: 'HEAD', text: 'fresh' } })
    await tick()
    expect(h.diffEditors[0]?.shown?.original.text).toBe('fresh')
  })

  /** And after a round trip through another workspace, where the tab set is rebuilt from disk. */
  it('starts from the loading state when the same diff is opened after a workspace switch', async () => {
    const second = deferred<GitDiffResult>()
    let call = 0
    const h = open({
      status: oneUnstaged,
      diff: () => (call++ === 0 ? Promise.resolve(loadedDiff) : second.promise),
    })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()

    h.view.show(workspace('w2'))
    h.view.show(workspace('w1'))
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(h.view.el.querySelector('.viewer-loading')).not.toBeNull()
    expect(h.diffEditors[0]?.shown).toBeNull()
  })
})

describe('FileViewerView file-tree operations', () => {
  it('hasUnsavedEditsUnder is false with nothing open, true for a dirty file itself, and true for a dirty descendant under a folder path', async () => {
    const h = open({ reads: { '/root/src/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    expect(h.view.hasUnsavedEditsUnder('/root/src/a.ts')).toBe(false)

    h.view.openPinned('/root/src/a.ts')
    await tick()
    expect(h.view.hasUnsavedEditsUnder('/root/src/a.ts')).toBe(false)

    edit(h, 'one\ntwo')
    expect(h.view.hasUnsavedEditsUnder('/root/src/a.ts')).toBe(true)
    expect(h.view.hasUnsavedEditsUnder('/root/src')).toBe(true)
    expect(h.view.hasUnsavedEditsUnder('/root/other')).toBe(false)
  })

  it('closeTabsUnder closes a file tab at or under the path and forgets its buffer, leaving a sibling tab alone', async () => {
    const h = open({
      reads: {
        '/root/src/a.ts': { kind: 'text', text: 'one' },
        '/root/sibling.ts': { kind: 'text', text: 'two' },
      },
    })
    h.view.show(workspace())
    h.view.openPinned('/root/src/a.ts')
    await tick()
    h.view.openPinned('/root/sibling.ts')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts', 'sibling.ts'])

    h.view.closeTabsUnder('/root/src')
    await tick()

    expect(titles(h.view)).toEqual(['sibling.ts'])
    expect(h.disposedBuffers).toContain('/root/src/a.ts')
  })

  it('closeTabsUnder also closes a diff tab whose repo-relative path resolves under the trashed/renamed path', async () => {
    const h = open({ status: () => Promise.resolve(cleanStatus), diff: () => Promise.resolve({ kind: 'empty' as const }) })
    h.view.show(workspace())
    h.view.openDiff('src/a.ts', 'unstaged')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts (unstaged)'])

    h.view.closeTabsUnder('/root/src')
    await tick()

    expect(titles(h.view)).toEqual([])
  })

  it('closeTabsUnder is a no-op when nothing open lies under the path', async () => {
    const h = open({ reads: { '/root/sibling.ts': { kind: 'text', text: 'two' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/sibling.ts')
    await tick()

    h.view.closeTabsUnder('/root/src')
    await tick()

    expect(titles(h.view)).toEqual(['sibling.ts'])
  })
})

describe('FileViewerView Browser and Pull Request views', () => {
  const PR1 = 'https://github.com/o/r/pull/1'
  const PR2 = 'https://github.com/o/r/pull/2'

  function pullRequestFeed(initial: Record<string, string> = {}) {
    const listeners = new Set<(map: PullRequestMap) => void>()
    const toMap = (urls: Record<string, string>): PullRequestMap =>
      Object.fromEntries(
        Object.entries(urls).map(([id, url]) => [id, { number: 1, title: 't', url, headRefName: 'b', state: 'OPEN' as const, isDraft: false, author: null }]),
      )
    const feed = {
      value: toMap(initial),
      subscribe: (listener: (map: PullRequestMap) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      push: (urls: Record<string, string>) => {
        feed.value = toMap(urls)
        for (const listener of [...listeners]) listener(feed.value)
      },
    }
    return feed
  }

  function withBrowser(options: Options = {}) {
    const guests = fakeGuests()
    const h = open({ ...options, createGuest: guests.create })
    document.body.append(h.view.el)
    return { h, guests: guests.guests }
  }

  function chip(view: FileViewerView, kind: 'browser' | 'pullRequest'): HTMLElement | null {
    return view.el.querySelector(`.special-tab[data-special="${kind}"]`)
  }

  function pickers(paneEl: HTMLElement): (string | null)[] {
    return [...paneEl.querySelectorAll('.browser-pane__menu')].map((el) => el.getAttribute('aria-label'))
  }

  function shownPane(view: FileViewerView): HTMLElement | null {
    return view.el.querySelector('.browser-pane:not([hidden])')
  }

  function bodyHidden(view: FileViewerView): boolean {
    return view.el.querySelector('.viewer-body')!.hasAttribute('hidden')
  }

  it('starts on the files, with the Browser chip and no Pull Request chip', async () => {
    const { h, guests } = withBrowser()
    h.view.show(workspace())
    await tick()
    expect(h.view.specialTab).toBeNull()
    expect(chip(h.view, 'browser')).not.toBeNull()
    expect(chip(h.view, 'pullRequest')).toBeNull()
    expect(shownPane(h.view)).toBeNull()
    expect(guests).toHaveLength(0)
  })

  it('shows the Browser on its chip, making its guest and loading the default URL once', async () => {
    const { h, guests } = withBrowser()
    h.view.show({ ...workspace(), browserURL: ' localhost:3000 ' })
    chip(h.view, 'browser')!.click()
    expect(h.view.specialTab).toBe('browser')
    expect(bodyHidden(h.view)).toBe(true)
    expect(shownPane(h.view)).not.toBeNull()
    expect(chip(h.view, 'browser')!.classList.contains('special-tab--active')).toBe(true)
    expect(guests).toHaveLength(1)
    expect(guests[0]!.calls).toEqual(['load http://localhost:3000/'])
  })

  it('leaves the special view on open, open pinned, open diff and activate, but not on closing a background tab', async () => {
    const reads = { '/root/a.ts': { kind: 'text' as const, text: 'a' }, '/root/b.ts': { kind: 'text' as const, text: 'b' } }
    const { h } = withBrowser({ reads })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    h.view.openPinned('/root/b.ts')
    await tick()

    for (const leave of [
      () => h.view.open('/root/a.ts'),
      () => h.view.openPinned('/root/b.ts'),
      () => h.view.openDiff('a.ts', 'unstaged'),
      () => click(h.view, '.tab[data-path="/root/a.ts"]'),
    ]) {
      h.view.showSpecial('browser')
      expect(h.view.specialTab).toBe('browser')
      leave()
      expect(h.view.specialTab).toBeNull()
      expect(bodyHidden(h.view)).toBe(false)
    }

    h.view.showSpecial('browser')
    click(h.view, '.tab[data-path="/root/b.ts"] .tab__close')
    await tick()
    expect(titles(h.view)).not.toContain('b.ts')
    expect(h.view.specialTab).toBe('browser')
  })

  it('marks no file tab active while a special view shows', async () => {
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    h.view.showSpecial('browser')
    expect(h.view.el.querySelector('.tab--active')).toBeNull()
  })

  it('does nothing to a special view on ⌘W, which falls through to the window', async () => {
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    h.view.showSpecial('browser')
    h.fire('menu:closeTab')
    await tick()
    expect(titles(h.view)).toEqual(['a.ts'])
    expect(h.view.specialTab).toBe('browser')
    expect(h.closeWindowCalls.count).toBe(1)
  })

  it('shows the Pull Request chip only while the workspace has a PR, and the two views are exclusive', async () => {
    const feed = pullRequestFeed({ w1: PR1 })
    const { h } = withBrowser({ pullRequests: feed })
    h.view.show(workspace())
    expect(chip(h.view, 'pullRequest')).not.toBeNull()
    expect([...h.view.el.querySelectorAll('.special-tab')].map((el) => el.getAttribute('data-special'))).toEqual([
      'pullRequest',
      'browser',
    ])
    chip(h.view, 'browser')!.click()
    expect(h.view.specialTab).toBe('browser')
    chip(h.view, 'pullRequest')!.click()
    expect(h.view.specialTab).toBe('pullRequest')
    chip(h.view, 'browser')!.click()
    expect(h.view.specialTab).toBe('browser')
    h.view.showSpecial('pullRequest')
    expect(h.view.specialTab).toBe('pullRequest')

    feed.push({})
    expect(chip(h.view, 'pullRequest')).toBeNull()
    expect(h.view.specialTab).toBeNull()
  })

  it('keeps the Browser when the PR goes away', async () => {
    const feed = pullRequestFeed({ w1: PR1 })
    const { h } = withBrowser({ pullRequests: feed })
    h.view.show(workspace())
    h.view.showSpecial('browser')
    feed.push({})
    expect(h.view.specialTab).toBe('browser')
  })

  it('refuses the Pull Request view with no PR, and does not leave it pending either', async () => {
    const feed = pullRequestFeed()
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } }, pullRequests: feed })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    h.view.showSpecial('pullRequest')
    expect(h.view.specialTab).toBeNull()
    feed.push({ w1: PR1 })
    expect(h.view.specialTab).toBeNull()
  })

  it('keeps the Browser the reader chose before the PR was detected', async () => {
    const feed = pullRequestFeed()
    const { h } = withBrowser({ pullRequests: feed })
    h.view.show(workspace())
    h.view.showSpecial('browser')
    feed.push({ w1: PR1 })
    expect(h.view.specialTab).toBe('browser')
  })

  it('comes back to the files of a workspace left on them, and a PR detected after the first visit stays a chip', async () => {
    const feed = pullRequestFeed({ w1: PR1 })
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } }, pullRequests: feed })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    h.view.show(workspace('w2'))
    h.view.show(workspace())
    expect(h.view.specialTab).toBeNull()

    h.view.show(workspace('w2'))
    feed.push({ w1: PR1, w2: PR2 })
    expect(h.view.specialTab).toBeNull()
    expect(chip(h.view, 'pullRequest')).not.toBeNull()
  })

  it('leaves the editor showing when the PR is detected over unsaved edits', async () => {
    const feed = pullRequestFeed()
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } }, pullRequests: feed })
    h.view.show(workspace())
    h.view.restore('w1', { openFiles: [{ url: '/root/a.ts', isPreview: false }], activeURL: '/root/a.ts' })
    await tick()
    edit(h, 'one\n')
    await tick()
    feed.push({ w1: PR1 })
    expect(h.view.specialTab).toBeNull()
    expect(chip(h.view, 'pullRequest')).not.toBeNull()
  })

  it('keeps a PR view the reader was on through unsaved edits, a detection blip and a switch away', async () => {
    const feed = pullRequestFeed({ w1: PR1 })
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } }, pullRequests: feed })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'one\n')
    await tick()
    h.view.showSpecial('pullRequest')
    feed.push({})
    feed.push({ w1: PR1 })
    expect(h.view.specialTab).toBe('pullRequest')

    feed.push({})
    h.view.show(workspace('w2'))
    feed.value = pullRequestFeed({ w1: PR1 }).value
    h.view.show(workspace())
    expect(h.view.specialTab).toBe('pullRequest')
  })

  it('opens a workspace on its PR view, at once or when the URL is detected', async () => {
    const feed = pullRequestFeed({ w1: PR1 })
    const { h } = withBrowser({ pullRequests: feed })
    h.view.show(workspace())
    expect(h.view.specialTab).toBe('pullRequest')

    h.view.show(workspace('w2'))
    expect(h.view.specialTab).toBeNull()
    feed.push({ w1: PR1, w2: PR2 })
    expect(h.view.specialTab).toBe('pullRequest')
  })

  it('opens a workspace on its PR view the first time only, then on the view it was left on', async () => {
    const { h } = withBrowser({ pullRequests: pullRequestFeed({ w1: PR1 }) })
    h.view.show(workspace())
    h.view.showSpecial('browser')
    h.view.show(workspace('w2'))
    h.view.show(workspace())
    expect(h.view.specialTab).toBe('browser')
  })

  it('gives the browser pane the device pickers and the PR pane none', () => {
    const { h } = withBrowser({ pullRequests: pullRequestFeed({ w1: PR1 }) })
    h.view.show(workspace())
    const session = h.view.browserSession('w1')
    expect(pickers(session.browser.el)).toEqual(['User Agent', 'Responsive viewport'])
    expect(pickers(session.pullRequest.el)).toEqual([])
  })

  it('seeds the PR view before its first load, navigates after it, and ignores an unchanged push', async () => {
    const feed = pullRequestFeed()
    const { h, guests } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } }, pullRequests: feed })
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    feed.push({ w1: PR1 })
    feed.push({ w1: PR2 })
    expect(guests).toHaveLength(0)
    expect(h.view.browserSession('w1').pullRequest.controller.urlString).toBe(PR2)

    h.view.showSpecial('pullRequest')
    expect(guests[0]!.calls).toEqual([`load ${PR2}`])
    feed.push({ w1: PR2 })
    expect(guests[0]!.calls).toHaveLength(1)
    feed.push({ w1: PR1 })
    expect(guests[0]!.calls).toEqual([`load ${PR2}`, `load ${PR1}`])
  })

  it('marks only the PR view’s guest as one whose outside links open in the default browser', () => {
    const { h, guests } = withBrowser({ pullRequests: pullRequestFeed({ w1: PR1 }) })
    h.view.show(workspace())
    h.view.showSpecial('pullRequest')
    h.view.showSpecial('browser')
    expect(guests.map((guest) => guest.routesLinksOut)).toEqual([true, false])
  })

  it('never reloads a page on a switch back, whatever the PR map says', async () => {
    const feed = pullRequestFeed({ w1: PR1 })
    const { h, guests } = withBrowser({ pullRequests: feed })
    h.view.show(workspace())
    h.view.showSpecial('pullRequest')
    h.view.show(workspace('w2'))
    feed.value = pullRequestFeed({ w1: PR2 }).value
    h.view.show(workspace())
    expect(guests[0]!.calls).toEqual([`load ${PR1}`])
    expect(h.view.specialTab).toBe('pullRequest')
  })

  it('comes back to the view each workspace was left on, and forgets it with the workspace', async () => {
    const feed = pullRequestFeed({ w1: PR1 })
    const { h } = withBrowser({ pullRequests: feed })
    h.view.show(workspace())
    h.view.show(workspace('w2'))
    h.view.showSpecial('browser')

    h.view.show(workspace())
    expect(h.view.specialTab).toBe('pullRequest')
    h.view.show(workspace('w2'))
    expect(h.view.specialTab).toBe('browser')

    h.view.evict('w2')
    h.view.show(workspace('w2'))
    expect(h.view.specialTab).toBeNull()
  })

  it('opens a worktree created from a pull request on its PR view, once the URL is detected', async () => {
    const feed = pullRequestFeed()
    const { h } = withBrowser({ pullRequests: feed })
    h.view.showPullRequestWhenDetected('w1')
    h.view.show(workspace())
    // Nothing detected yet: the chip isn't even there, so the files show rather than an empty pane.
    expect(h.view.specialTab).toBeNull()
    expect(bodyHidden(h.view)).toBe(false)

    feed.push({ w1: PR1 })
    expect(h.view.specialTab).toBe('pullRequest')
    expect(shownPane(h.view)).not.toBeNull()
  })

  it('drops the pending PR view when the reader opens a file first', async () => {
    const feed = pullRequestFeed()
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } }, pullRequests: feed })
    h.view.showPullRequestWhenDetected('w1')
    h.view.show(workspace())
    h.view.open('/root/a.ts')
    feed.push({ w1: PR1 })
    expect(h.view.specialTab).toBeNull()
  })

  it('seeds the Browser from a Default URL edit only until it has loaded', async () => {
    const { h, guests } = withBrowser()
    h.view.show(workspace())
    h.view.show({ ...workspace(), browserURL: 'http://localhost:5173' })
    h.view.showSpecial('browser')
    expect(guests[0]!.calls).toEqual(['load http://localhost:5173/'])
    h.view.show({ ...workspace(), browserURL: 'http://localhost:9999' })
    expect(h.view.browserSession('w1').browser.controller.urlString).toBe('http://localhost:5173')
  })

  it('keeps each workspace’s browser — guest, user agent and viewport — across a switch', async () => {
    const { h, guests } = withBrowser()
    h.view.show(workspace())
    h.view.showSpecial('browser')
    const controller = h.view.browserSession('w1').browser.controller
    controller.setUserAgent({ name: 'Firefox — macOS', userAgent: 'ff' })
    controller.setViewport({ width: 375, height: 667 })

    h.view.show(workspace('w2'))
    expect(shownPane(h.view)).toBeNull()
    h.view.show(workspace())
    expect(h.view.specialTab).toBe('browser')
    expect(h.view.browserSession('w1').browser.controller).toBe(controller)
    expect(controller.userAgentName).toBe('Firefox — macOS')
    expect(controller.viewport).toEqual({ width: 375, height: 667 })
    expect(guests).toHaveLength(1)
    expect(guests[0]!.calls.filter((call) => call.startsWith('load'))).toHaveLength(1)
  })

  it('clears a rejected address when its view is hidden', async () => {
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show(workspace())
    h.view.showSpecial('browser')
    const controller = h.view.browserSession('w1').browser.controller
    controller.load('file:///etc/hosts')
    expect(shownPane(h.view)!.querySelector('.browser-pane__failure-title')?.textContent).toBe('Not a Valid Address')
    h.view.open('/root/a.ts')
    expect(controller.addressError).toBeNull()
  })

  it('does not save a dirty file on ⌘S while a special view covers it', async () => {
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'one' } } })
    h.view.show(workspace())
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'one\ntwo')
    h.view.showSpecial('browser')

    h.fire('menu:save')
    await tick()
    expect(h.saves).toEqual([])
    expect(h.view.el.querySelector('.tab__dot')).not.toBeNull()
  })

  it('takes ⌘L only with ⌘ alone, not a plain l or ⌘ with another modifier', async () => {
    const { h } = withBrowser()
    h.view.show({ ...workspace(), browserURL: 'http://localhost:3000' })
    h.view.showSpecial('browser')
    const input = shownPane(h.view)!.querySelector('.browser-pane__address') as HTMLInputElement
    for (const modifiers of [{}, { metaKey: true, ctrlKey: true }, { metaKey: true, altKey: true }, { metaKey: true, shiftKey: true }]) {
      const event = new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true, ...modifiers })
      document.dispatchEvent(event)
      expect(event.defaultPrevented, JSON.stringify(modifiers)).toBe(false)
      expect(document.activeElement, JSON.stringify(modifiers)).not.toBe(input)
    }
  })

  it('focuses the address bar when main forwards ⌘L from inside the guest, only while a special view shows', async () => {
    const { h } = withBrowser({ reads: { '/root/a.ts': { kind: 'text', text: 'a' } } })
    h.view.show({ ...workspace(), browserURL: 'http://localhost:3000' })
    h.view.showSpecial('browser')
    const input = shownPane(h.view)!.querySelector('.browser-pane__address') as HTMLInputElement

    h.fire('menu:focusAddressBar')
    expect(document.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])

    input.blur()
    h.view.open('/root/a.ts')
    h.fire('menu:focusAddressBar')
    expect(document.activeElement).not.toBe(input)
  })

  it('⌘L focuses the address bar with its text selected, and a second press re-selects', async () => {
    const { h } = withBrowser()
    h.view.show({ ...workspace(), browserURL: 'http://localhost:3000' })
    h.view.showSpecial('browser')
    const input = shownPane(h.view)!.querySelector('.browser-pane__address') as HTMLInputElement
    const press = (): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true })
      document.dispatchEvent(event)
      return event
    }

    expect(press().defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])

    input.setSelectionRange(3, 3)
    press()
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])

    input.blur()
    h.view.open('/root/a.ts')
    expect(press().defaultPrevented).toBe(false)
    expect(document.activeElement).not.toBe(input)
  })
})

describe('FileViewerView markdown preview', () => {
  const README = '/root/docs/README.md'
  const NOTES = '/root/docs/notes.md'
  const CODE = '/root/a.ts'

  function openMarkdown(options: Options = {}): Harness {
    const h = open({
      reads: {
        [README]: { kind: 'text', text: '# Readme\n\n[notes](notes.md) [site](https://example.com/) ![pic](pic.png)' },
        [NOTES]: { kind: 'text', text: 'notes text' },
        [CODE]: { kind: 'text', text: 'const a = 1' },
      },
      ...options,
    })
    document.body.append(h.view.el)
    h.view.show(workspace())
    return h
  }

  const toggle = (view: FileViewerView): HTMLElement | null => view.el.querySelector('[data-testid="markdown-preview-toggle"]')
  const frame = (view: FileViewerView): HTMLIFrameElement | null => view.el.querySelector('.markdown-preview__frame')
  const frameText = (view: FileViewerView): string => frame(view)?.contentDocument?.body?.textContent ?? ''

  async function turnOn(h: Harness): Promise<void> {
    toggle(h.view)!.click()
    await until(() => frameText(h.view).includes('Readme') || frameText(h.view).includes('notes text'))
  }

  it('offers the toggle only while a markdown file is the active tab', async () => {
    const h = openMarkdown()
    expect(toggle(h.view)).toBeNull()
    h.view.open(README)
    await tick()
    const chip = toggle(h.view)!
    expect(chip.getAttribute('aria-pressed')).toBe('false')
    expect(chip.title).toBe('Show the rendered markdown preview')
    expect(chip.getAttribute('aria-label')).toBe('Preview Markdown')
    // Before the Browser chip.
    expect(chip.nextElementSibling?.getAttribute('data-special')).toBe('browser')

    h.view.openPinned(CODE)
    await tick()
    expect(toggle(h.view)).toBeNull()

    h.view.openDiff('docs/README.md', 'unstaged')
    await tick()
    expect(toggle(h.view)).toBeNull()

    h.view.openPinned(README)
    h.view.showSpecial('browser')
    expect(toggle(h.view)).toBeNull()
  })

  it('hides the toggle for a markdown tab that can never show a preview: too large, or binary/NUL', async () => {
    const TOO_BIG = '/root/docs/big.md'
    const BINARY = '/root/docs/binary.md'
    const h = openMarkdown({
      reads: {
        [TOO_BIG]: { kind: 'tooLarge', byteCount: 209_715_200 },
        [BINARY]: { kind: 'nonText', extension: 'md' },
      },
    })
    h.view.open(TOO_BIG)
    await tick()
    expect(toggle(h.view)).toBeNull()

    h.view.open(BINARY)
    await tick()
    expect(toggle(h.view)).toBeNull()

    // Still offered once the tab is back on an editable file.
    h.view.open(README)
    await tick()
    expect(toggle(h.view)).not.toBeNull()
  })

  it('splits the editor with the preview, and gives the editor back whole when turned off, never disposing it', async () => {
    const h = openMarkdown()
    h.view.open(README)
    await tick()
    const editor = h.editors[0]!
    expect(frame(h.view)).toBeNull()

    await turnOn(h)
    const chip = toggle(h.view)!
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    expect(chip.title).toBe('Hide the rendered markdown preview')
    const split = h.view.el.querySelector('.viewer-body > .splitter--columns')!
    expect(split.firstElementChild).toBe(editor.el)
    expect(split.lastElementChild?.querySelector('.markdown-preview__frame')).toBe(frame(h.view))
    expect(frame(h.view)!.getAttribute('sandbox')).toBe('allow-same-origin')
    expect(editor.shown?.path).toBe(README)

    toggle(h.view)!.click()
    await tick()
    expect(frame(h.view)).toBeNull()
    expect(h.view.el.querySelector('.splitter')).toBeNull()
    expect(editor.el.parentElement?.classList.contains('viewer-body')).toBe(true)
    expect(h.editors).toHaveLength(1)
    expect(editor.disposeCount).toBe(0)
    expect(editor.shown?.path).toBe(README)
  })

  it('keeps the toggle per tab, and forgets it when the tab closes', async () => {
    const h = openMarkdown()
    h.view.openPinned(README)
    await tick()
    await turnOn(h)

    h.view.openPinned(NOTES)
    await tick()
    expect(toggle(h.view)!.getAttribute('aria-pressed')).toBe('false')
    expect(frame(h.view)).toBeNull()

    h.view.openPinned(README)
    await until(() => frameText(h.view).includes('Readme'))
    expect(toggle(h.view)!.getAttribute('aria-pressed')).toBe('true')
    expect(h.view.tabsSnapshot()).toEqual({
      openFiles: [
        { url: README, isPreview: false },
        { url: NOTES, isPreview: false },
      ],
      activeURL: README,
    })

    click(h.view, '.tab--active .tab__close')
    await tick()
    h.view.openPinned(README)
    await tick()
    expect(toggle(h.view)!.getAttribute('aria-pressed')).toBe('false')
    expect(frame(h.view)).toBeNull()
  })

  it('renders the editor text at once when shown, then each edit after the debounce', async () => {
    const h = openMarkdown()
    h.view.open(README)
    await tick()
    edit(h, 'unsaved first')
    await tick()
    const update = vi.spyOn(MarkdownPreviewView.prototype, 'update')
    toggle(h.view)!.click()
    expect(update.mock.calls).toEqual([['unsaved first']])
    await until(() => frameText(h.view).includes('unsaved first'))
    expect(frameText(h.view)).toContain('unsaved first')

    edit(h, 'second')
    edit(h, 'third')
    await sleep(MARKDOWN_PREVIEW_DEBOUNCE_MS / 2)
    expect(update.mock.calls).toEqual([['unsaved first']])
    expect(frameText(h.view)).toContain('unsaved first')
    await until(() => frameText(h.view).includes('third'))
    expect(frameText(h.view)).toContain('third')
    expect(update.mock.calls).toEqual([['unsaved first'], ['third']])
    update.mockRestore()
  })

  it('places the document by its tab: images and links resolve against the tab path in the tab workspace', async () => {
    const h = openMarkdown()
    h.view.open(README)
    await tick()
    await turnOn(h)
    const doc = frame(h.view)!.contentDocument!
    expect(doc.querySelector('img')?.getAttribute('src')).toBe(markdownResourceURL('w1', '/root/docs/pic.png'))

    const links = [...doc.querySelectorAll('a')]
    links[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(h.previewLinks).toEqual(['https://example.com/'])

    links[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await tick()
    expect(h.view.tabsSnapshot().activeURL).toBe(NOTES)
  })

  it('applies the stored ratio, and persists a double-click reset app-wide', async () => {
    let release: (ratio: number) => void = () => {}
    const h = openMarkdown({ previewRatio: () => new Promise((resolve) => (release = resolve)) })
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ top: 0, left: 0, width: 1006, height: 600 } as DOMRect)
    try {
      h.view.open(README)
      await tick()
      await turnOn(h)
      const split = (): HTMLElement => h.view.el.querySelector('.splitter--columns')!
      expect(split().style.gridTemplateColumns).toBe('0.5fr 6px 0.5fr')

      release(0.3)
      await tick()
      expect(split().style.gridTemplateColumns).toBe('0.3fr 6px 0.7fr')

      split().querySelector('.splitter__divider')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      expect(split().style.gridTemplateColumns).toBe('0.5fr 6px 0.5fr')
      expect(h.previewRatioWrites).toEqual([0.5])

      // Another previewed file takes the ratio of the moment, not the one read at launch.
      h.view.openPinned(NOTES)
      await tick()
      await turnOn(h)
      expect(split().style.gridTemplateColumns).toBe('0.5fr 6px 0.5fr')
    } finally {
      rect.mockRestore()
    }
  })
})

describe('the unsaved buffers main asks about', () => {
  const reads: Record<string, FileContents> = {
    '/root/a.ts': { kind: 'text', text: 'one' },
    '/root/b.ts': { kind: 'text', text: 'two' },
  }

  /** `a.ts` edited in `w1`, then `b.ts` edited in `w2` — the stores of two workspaces. */
  async function twoDirtyStores(write?: Options['write']): Promise<Harness> {
    const h = open({ reads, write })
    h.view.show({ ...workspace('w1'), name: 'frontend' })
    h.view.openPinned('/root/a.ts')
    await tick()
    edit(h, 'one+')
    h.view.show(workspace('w2'))
    h.view.openPinned('/root/b.ts')
    await tick()
    edit(h, 'two+')
    return h
  }

  it('lists the dirty buffers of every store, or of the named ones', async () => {
    const h = await twoDirtyStores()
    expect(h.view.dirtyDocuments(null)).toEqual([
      { path: '/root/a.ts', name: 'a.ts', workspaceID: 'w1' },
      { path: '/root/b.ts', name: 'b.ts', workspaceID: 'w2' },
    ])
    expect(h.view.dirtyDocuments(['w2'])).toEqual([{ path: '/root/b.ts', name: 'b.ts', workspaceID: 'w2' }])
    expect(h.view.dirtyDocuments([])).toEqual([])
  })

  it('saves each through its own store, in a workspace not on screen too', async () => {
    const h = await twoDirtyStores()
    const result = await h.view.saveDocuments(h.view.dirtyDocuments(null))
    expect(result).toEqual({ cancelled: false, failed: [] })
    expect(h.saves).toEqual([
      { path: '/root/a.ts', text: 'one+', force: false },
      { path: '/root/b.ts', text: 'two+', force: false },
    ])
    expect(h.view.dirtyDocuments(null)).toEqual([])
  })

  it('reports a failed or refused write by name and reason', async () => {
    const h = await twoDirtyStores((path) =>
      path === '/root/a.ts' ? { outcome: 'failed', message: 'EACCES: permission denied' } : { outcome: 'denied' },
    )
    expect(await h.view.saveDocuments(h.view.dirtyDocuments(null))).toEqual({
      cancelled: false,
      failed: [
        { name: 'a.ts', reason: 'EACCES: permission denied' },
        { name: 'b.ts', reason: 'The file is outside this workspace’s folder.' },
      ],
    })
  })

  it('asks through the conflict alert, force-writes on Overwrite, and takes the alert down', async () => {
    const h = await twoDirtyStores((_path, _text, force) => (force ? { outcome: 'written' } : { outcome: 'conflict' }))
    const pending = h.view.saveDocuments([{ path: '/root/a.ts', name: 'a.ts', workspaceID: 'w1' }])
    await tick()
    // `a.ts` belongs to `w1`, and `w2` is on screen, so the title says whose file it is.
    expect(textOf(h.view, '.viewer-alert__title')).toBe('“a.ts” in “frontend” changed on disk')
    click(h.view, '.viewer-alert__button', 'Overwrite')
    expect(await pending).toEqual({ cancelled: false, failed: [] })
    expect(h.saves.at(-1)).toEqual({ path: '/root/a.ts', text: 'one+', force: true })
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
  })

  it('names no workspace for a conflict in the workspace on screen', async () => {
    const h = await twoDirtyStores(() => ({ outcome: 'conflict' }))
    const pending = h.view.saveDocuments([{ path: '/root/b.ts', name: 'b.ts', workspaceID: 'w2' }])
    await tick()
    expect(textOf(h.view, '.viewer-alert__title')).toBe('“b.ts” changed on disk')
    click(h.view, '.viewer-alert__button', 'Cancel')
    await pending
  })

  it('stops on Cancel and goes on past Keep Disk Version without writing', async () => {
    const h = await twoDirtyStores(() => ({ outcome: 'conflict' }))
    const cancelled = h.view.saveDocuments(h.view.dirtyDocuments(null))
    await tick()
    click(h.view, '.viewer-alert__button', 'Cancel')
    expect(await cancelled).toEqual({ cancelled: true, failed: [] })
    expect(h.saves).toHaveLength(1)

    const kept = h.view.saveDocuments(h.view.dirtyDocuments(null))
    await tick()
    click(h.view, '.viewer-alert__button', 'Keep Disk Version')
    await tick()
    click(h.view, '.viewer-alert__button', 'Keep Disk Version')
    expect(await kept).toEqual({ cancelled: false, failed: [] })
    expect(h.saves.every((save) => !save.force)).toBe(true)
  })

  // A removed workspace must not keep the app asking to save its files at the next quit.
  it('evict drops a removed workspace’s buffers, leaving the others alone', async () => {
    const h = await twoDirtyStores()

    h.view.evict('w1')

    expect(h.view.dirtyDocuments(null)).toEqual([{ path: '/root/b.ts', name: 'b.ts', workspaceID: 'w2' }])
    // The store is gone, not merely emptied: a save aimed at it writes nothing.
    expect(await h.view.saveDocuments([{ path: '/root/a.ts', name: 'a.ts', workspaceID: 'w1' }])).toEqual({
      cancelled: false,
      failed: [],
    })
    expect(h.saves).toEqual([])

    // A fresh store on the way back in, not the disposed one: the file is read from disk again, and
    // the edit that was dropped is not there to come back.
    h.view.show({ ...workspace('w1'), name: 'frontend' })
    h.view.openPinned('/root/a.ts')
    await tick()
    expect(h.readCalls.filter((path) => path === '/root/a.ts')).toHaveLength(2)
    expect(h.view.dirtyDocuments(['w1'])).toEqual([])
  })

  // The guests of a removed workspace keep running otherwise, with no row to reach them through.
  it('evict takes the removed workspace’s browser panes with it', async () => {
    const h = open({ reads })
    h.view.show(workspace('w1'))
    h.view.show(workspace('w2'))
    expect(h.view.el.querySelectorAll('.browser-pane')).toHaveLength(4)

    h.view.evict('w1')

    expect(h.view.el.querySelectorAll('.browser-pane')).toHaveLength(2)
    // A workspace of the same id added again gets fresh panes, not the disposed ones.
    h.view.show(workspace('w1'))
    expect(h.view.el.querySelectorAll('.browser-pane')).toHaveLength(4)
  })

  it('evict of the workspace on screen empties the viewer and forgets its buffers', async () => {
    const h = await twoDirtyStores()

    h.view.evict('w2')

    expect(h.view.dirtyDocuments(null)).toEqual([{ path: '/root/a.ts', name: 'a.ts', workspaceID: 'w1' }])
    expect(h.view.el.querySelector('.tab')).toBeNull()
    // Back to `w1`: its own buffer survived the eviction of the other workspace.
    h.view.show({ ...workspace('w1'), name: 'frontend' })
    expect(h.view.dirtyDocuments(['w1'])).toEqual([{ path: '/root/a.ts', name: 'a.ts', workspaceID: 'w1' }])
  })

  it('answers Cancel for a conflict alert that a workspace switch takes down', async () => {
    const h = await twoDirtyStores(() => ({ outcome: 'conflict' }))
    const pending = h.view.saveDocuments(h.view.dirtyDocuments(['w1']))
    await tick()
    h.view.show(workspace('w1'))
    expect(await pending).toEqual({ cancelled: true, failed: [] })
    expect(h.view.el.querySelector('.viewer-alert')).toBeNull()
  })
})
