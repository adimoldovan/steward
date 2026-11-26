import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DocumentStore, type DocumentBuffer } from '../../../src/renderer/documents.ts'
import { bufferURI, createMonacoBuffer } from '../../../src/renderer/editor.ts'
import { monaco } from '../../../src/renderer/monaco.ts'
import { isConflict } from '../../../src/main/fileSystem.ts'
import type { FileContents, WriteResult } from '../../../src/shared/fileSystem.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'

/** Drains every pending microtask (including chained ones) before the next assertion. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * A buffer that records what was done to it. `type` is what a keystroke does — an edit that fires
 * the change event; `setValue` is what a whole-file reload does, and is counted so a reload applying
 * itself in more than one pass would be visible.
 */
class FakeBuffer implements DocumentBuffer {
  setValueCalls = 0
  disposed = false
  private readonly listeners = new Set<() => void>()

  constructor(private value: string) {}

  getValue(): string {
    return this.value
  }

  setValue(text: string): void {
    this.setValueCalls += 1
    this.value = text
    this.fire()
  }

  onDidChangeContent(listener: () => void): { dispose(): void } {
    this.listeners.add(listener)
    return { dispose: () => this.listeners.delete(listener) }
  }

  dispose(): void {
    this.disposed = true
  }

  type(text: string): void {
    this.value += text
    this.fire()
  }

  private fire(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

const buffers = new Map<string, FakeBuffer>()
/** Every buffer built, in order — `buffers` keeps only the last one per path. */
const createdBuffers: string[] = []

function fakeBufferFor(path: string, text: string): DocumentBuffer {
  const buffer = new FakeBuffer(text)
  buffers.set(path, buffer)
  createdBuffers.push(path)
  return buffer
}

function bufferAt(path: string): FakeBuffer {
  const buffer = buffers.get(path)
  if (buffer === undefined) throw new Error(`no buffer for ${path}`)
  return buffer
}

/**
 * A disk of text files, and the same write path the main process runs: the real `isConflict` decides,
 * so the truth table is exercised with the baseline and the pending text the store actually sends
 * rather than with values a test made up.
 */
class FakeDisk {
  readonly reads: string[] = []
  readonly writes: Array<{ path: string; text: string; baseline: string | null; force: boolean }> = []
  /** Held reads, so a test can land a save or an edit while a read is in flight. */
  private pendingReads: Array<() => void> = []
  holdReads = false

  constructor(private readonly files: Map<string, FileContents>) {}

  set(path: string, text: string): void {
    this.files.set(path, { kind: 'text', text })
  }

  setContents(path: string, contents: FileContents): void {
    this.files.set(path, contents)
  }

  remove(path: string): void {
    this.files.delete(path)
  }

  releaseReads(): void {
    const held = this.pendingReads
    this.pendingReads = []
    for (const release of held) release()
  }

  read = async (_workspaceID: string, path: string): Promise<FileContents> => {
    this.reads.push(path)
    // Sampled when the read starts, not when it is released: a held read is one that saw the disk
    // as it was before whatever happened while it was in flight.
    const contents = this.files.get(path) ?? { kind: 'denied' }
    if (this.holdReads) await new Promise<void>((resolve) => this.pendingReads.push(resolve))
    return contents
  }

  write = async (
    _workspaceID: string,
    path: string,
    text: string,
    options: { baseline: string | null; force: boolean },
  ): Promise<WriteResult> => {
    this.writes.push({ path, text, baseline: options.baseline, force: options.force })
    if (!options.force) {
      const existing = this.files.get(path)
      const onDisk = existing?.kind === 'text' ? existing.text : null
      if (isConflict(onDisk, options.baseline, text)) return { outcome: 'conflict' }
    }
    this.set(path, text)
    return { outcome: 'written' }
  }
}

let disk: FakeDisk

function stubApi(overrides: Partial<StewardApi['files']> = {}): StewardApi {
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
      read: disk.read,
      pathKind: () => Promise.resolve('missing'),
      bytes: () => Promise.resolve(null),
      write: disk.write,
      create: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      rename: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      move: () => Promise.resolve({ kind: 'failed', message: 'not implemented' }),
      trash: () => Promise.resolve('not implemented'),
      watch: () => {},
      unwatch: () => {},
      reveal: () => {},
      onChanged: () => () => {},
      ...overrides,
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
      log: () => Promise.resolve(null),
      onRefresh: () => () => {},
    },
  }
}

beforeEach(() => {
  buffers.clear()
  createdBuffers.length = 0
  disk = new FakeDisk(new Map([['/root/a.txt', { kind: 'text', text: 'one\ntwo' }]]))
  vi.stubGlobal('steward', stubApi())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A store whose document for `path` has finished loading. */
async function loaded(path = '/root/a.txt'): Promise<DocumentStore> {
  const store = new DocumentStore('w1', fakeBufferFor)
  store.open(path)
  await tick()
  return store
}

describe('the document model', () => {
  it('is not dirty while it is loading, and holds no text yet', async () => {
    const store = new DocumentStore('w1', fakeBufferFor)
    const document = store.open('/root/a.txt')

    expect(document.state.kind).toBe('loading')
    expect(document.text).toBe('')
    expect(document.isDirty).toBe(false)

    await tick()
    expect(document.state.kind).toBe('text')
    expect(document.text).toBe('one\ntwo')
    expect(document.isDirty).toBe(false)
    store.dispose()
  })

  it('is never dirty when the file is not text', async () => {
    disk.setContents('/root/logo.png', { kind: 'nonText', extension: 'png' })
    const store = await loaded('/root/logo.png')
    const document = store.get('/root/logo.png')

    expect(document?.state).toEqual({ kind: 'nonText', extension: 'png' })
    expect(document?.buffer).toBeNull()
    expect(document?.isDirty).toBe(false)
    expect(store.dirtyPaths()).toEqual([])
    store.dispose()
  })

  it('carries the size of a file that is too large, and the reason a read was refused', async () => {
    disk.setContents('/root/big.bin', { kind: 'tooLarge', byteCount: 104857601 })
    disk.setContents('/root/outside.txt', { kind: 'denied' })
    const store = await loaded('/root/big.bin')
    store.open('/root/outside.txt')
    await tick()

    expect(store.get('/root/big.bin')?.state).toEqual({ kind: 'tooLarge', byteCount: 104857601 })
    expect(store.get('/root/outside.txt')?.state).toEqual({ kind: 'denied' })
    store.dispose()
  })

  // A bare newline is the keystroke a delegate-based dirty flag misses, so it is checked through
  // the real Monaco model.
  it('goes dirty when a bare newline is typed into the real Monaco model', async () => {
    const store = new DocumentStore('w1', createMonacoBuffer)
    const document = store.open('/root/a.txt')
    await tick()
    expect(document.isDirty).toBe(false)

    // Scoped by the store's workspace id, which is what lets two workspaces share a folder.
    const model = monaco.editor.getModel(bufferURI('/root/a.txt', 'w1'))
    model!.applyEdits([{ range: new monaco.Range(2, 4, 2, 4), text: '\n' }])

    expect(document.text).toBe('one\ntwo\n')
    expect(document.isDirty).toBe(true)
    expect(store.dirtyPaths()).toEqual(['/root/a.txt'])
    store.dispose()
  })

  // Monaco refuses a second model on one URI, and a plain worktree shares its parent's folder by
  // design, so two DocumentStores opening the same absolute path is a normal arrangement, not an
  // edge case. `scopedBuffer` is what keeps the two composed stores from colliding; nothing else
  // in this suite builds two stores against the real model at once to prove it.
  it('lets two DocumentStores open the same path against the real Monaco model without colliding', async () => {
    const storeA = new DocumentStore('ws-a', createMonacoBuffer)
    const storeB = new DocumentStore('ws-b', createMonacoBuffer)
    const documentA = storeA.open('/root/a.txt')
    const documentB = storeB.open('/root/a.txt')
    await tick()

    documentB.buffer!.setValue('edited in b')

    expect(documentA.text).toBe('one\ntwo')
    expect(documentB.text).toBe('edited in b')
    storeA.dispose()
    storeB.dispose()
  })

  it('goes dirty on a typed newline and reports the change to its listeners', async () => {
    const store = await loaded()
    const changed: string[] = []
    store.onChange((document) => changed.push(document.path))

    bufferAt('/root/a.txt').type('\n')

    expect(store.isDirty('/root/a.txt')).toBe(true)
    expect(changed).toEqual(['/root/a.txt'])
    store.dispose()
  })

  it('goes clean again when the edit is undone by hand', async () => {
    const store = await loaded()
    const buffer = bufferAt('/root/a.txt')

    buffer.type('\n')
    expect(store.isDirty('/root/a.txt')).toBe(true)

    buffer.setValue('one\ntwo')
    expect(store.isDirty('/root/a.txt')).toBe(false)
    store.dispose()
  })

  it('forgets a document, disposing its buffer and its unsaved edits', async () => {
    const store = await loaded()
    bufferAt('/root/a.txt').type('!')

    store.forget('/root/a.txt')

    expect(store.get('/root/a.txt')).toBeUndefined()
    expect(bufferAt('/root/a.txt').disposed).toBe(true)
    expect(store.dirtyPaths()).toEqual([])
    store.dispose()
  })

  // `FileDocument` is exported and built directly by `scripts/monaco-checks.ts`, so the state after
  // dispose is a real one and not a private detail: a buffer that is gone must not read as text with
  // unsaved edits in it.
  it('is closed, and not dirty, once its buffer has been disposed', async () => {
    const store = await loaded()
    const document = store.open('/root/a.txt')
    bufferAt('/root/a.txt').type('!')
    expect(document.isDirty).toBe(true)

    document.dispose()

    expect(document.state).toEqual({ kind: 'closed' })
    expect(document.buffer).toBeNull()
    expect(document.isDirty).toBe(false)
    store.dispose()
  })
})

describe('save', () => {
  it('refuses a clean document without writing anything, so it cannot raise a conflict', async () => {
    const store = await loaded()
    // The disk moved on under a clean buffer, which is exactly the case a spurious conflict alert
    // would fire on. The watcher reloads a clean buffer instead.
    disk.set('/root/a.txt', 'changed elsewhere')

    expect(await store.save('/root/a.txt')).toEqual({ outcome: 'noop' })
    expect(disk.writes).toEqual([])
    store.dispose()
  })

  it('refuses a document that is not text, and an unknown path', async () => {
    disk.setContents('/root/logo.png', { kind: 'nonText', extension: 'png' })
    const store = await loaded('/root/logo.png')

    expect(await store.save('/root/logo.png')).toEqual({ outcome: 'noop' })
    expect(await store.save('/root/never-opened.txt')).toEqual({ outcome: 'noop' })
    expect(disk.writes).toEqual([])
    store.dispose()
  })

  it('sends the buffer and the baseline, and clears the dirty flag when the write lands', async () => {
    const store = await loaded()
    bufferAt('/root/a.txt').type('!')

    expect(await store.save('/root/a.txt')).toEqual({ outcome: 'written' })

    expect(disk.writes).toEqual([
      { path: '/root/a.txt', text: 'one\ntwo!', baseline: 'one\ntwo', force: false },
    ])
    expect(store.isDirty('/root/a.txt')).toBe(false)
    expect(store.get('/root/a.txt')?.baseline).toBe('one\ntwo!')
    store.dispose()
  })

  // `FileDocument.isConflict` in all four shapes, driven end to end: the store chooses
  // what to send, the real rule decides, and the store applies the answer.
  describe('the conflict truth table', () => {
    it('writes when the disk still holds the baseline', async () => {
      const store = await loaded()
      bufferAt('/root/a.txt').type('!')

      expect(await store.save('/root/a.txt')).toEqual({ outcome: 'written' })
      expect(store.isDirty('/root/a.txt')).toBe(false)
      store.dispose()
    })

    it('conflicts when the disk agrees with neither the baseline nor the pending text', async () => {
      const store = await loaded()
      bufferAt('/root/a.txt').type('!')
      disk.set('/root/a.txt', 'someone else wrote this')

      expect(await store.save('/root/a.txt')).toEqual({ outcome: 'conflict' })

      // Nothing was written, and the buffer keeps the edits so the alert has something to overwrite with.
      expect(disk.reads).toContain('/root/a.txt')
      expect(store.isDirty('/root/a.txt')).toBe(true)
      expect(store.get('/root/a.txt')?.baseline).toBe('one\ntwo')
      store.dispose()
    })

    it('writes when the disk already holds exactly the text about to be written', async () => {
      const store = await loaded()
      bufferAt('/root/a.txt').type('!')
      disk.set('/root/a.txt', 'one\ntwo!')

      expect(await store.save('/root/a.txt')).toEqual({ outcome: 'written' })
      expect(store.isDirty('/root/a.txt')).toBe(false)
      store.dispose()
    })

    it('writes when the disk cannot be read as text at all — a deleted file is recreated', async () => {
      const store = await loaded()
      bufferAt('/root/a.txt').type('!')
      disk.remove('/root/a.txt')

      expect(await store.save('/root/a.txt')).toEqual({ outcome: 'written' })
      expect(store.isDirty('/root/a.txt')).toBe(false)
      store.dispose()
    })
  })

  it('overwrites on force, skipping both the clean guard and the conflict check', async () => {
    const store = await loaded()
    bufferAt('/root/a.txt').type('!')
    disk.set('/root/a.txt', 'someone else wrote this')
    expect(await store.save('/root/a.txt')).toEqual({ outcome: 'conflict' })

    expect(await store.save('/root/a.txt', { force: true })).toEqual({ outcome: 'written' })

    expect(disk.writes[1]).toEqual({ path: '/root/a.txt', text: 'one\ntwo!', baseline: 'one\ntwo', force: true })
    expect(store.isDirty('/root/a.txt')).toBe(false)
    store.dispose()
  })

  // `savedText = snapshot`, not `= text`. Advancing to the buffer as it stands after the
  // write would silently drop the edits typed while it was in flight.
  it('advances the baseline to the text that was written, so an edit typed during the save stays dirty', async () => {
    const store = await loaded()
    const buffer = bufferAt('/root/a.txt')
    buffer.type('!')

    const saving = store.save('/root/a.txt')
    buffer.type('typed while saving')
    expect(await saving).toEqual({ outcome: 'written' })

    expect(store.get('/root/a.txt')?.baseline).toBe('one\ntwo!')
    expect(store.isDirty('/root/a.txt')).toBe(true)
    store.dispose()
  })

  it('keeps the tab dirty and the buffer intact when the write fails', async () => {
    vi.stubGlobal(
      'steward',
      stubApi({ write: () => Promise.resolve({ outcome: 'failed', message: 'EACCES: permission denied' }) }),
    )
    const store = await loaded()
    bufferAt('/root/a.txt').type('!')

    expect(await store.save('/root/a.txt')).toEqual({ outcome: 'failed', message: 'EACCES: permission denied' })

    expect(store.isDirty('/root/a.txt')).toBe(true)
    expect(store.get('/root/a.txt')?.text).toBe('one\ntwo!')
    expect(store.get('/root/a.txt')?.baseline).toBe('one\ntwo')
    store.dispose()
  })

  it('reports a bridge that rejected outright as a failure rather than losing the edits', async () => {
    vi.stubGlobal('steward', stubApi({ write: () => Promise.reject(new Error('no handler')) }))
    const store = await loaded()
    bufferAt('/root/a.txt').type('!')

    expect(await store.save('/root/a.txt')).toEqual({ outcome: 'failed', message: 'no handler' })
    expect(store.isDirty('/root/a.txt')).toBe(true)
    store.dispose()
  })

  it('leaves the disk alone and takes its version when the conflict alert says keep it', async () => {
    const store = await loaded()
    bufferAt('/root/a.txt').type('!')
    disk.set('/root/a.txt', 'someone else wrote this')

    await store.discardChanges('/root/a.txt')

    expect(store.get('/root/a.txt')?.text).toBe('someone else wrote this')
    expect(store.isDirty('/root/a.txt')).toBe(false)
    expect(disk.writes).toEqual([])
    store.dispose()
  })
})

describe('external reload', () => {
  it('re-reads a clean document when the signal names it, and applies the change in one pass', async () => {
    const store = await loaded()
    disk.set('/root/a.txt', 'rewritten by an agent')

    store.reconcile({ paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    expect(store.get('/root/a.txt')?.text).toBe('rewritten by an agent')
    expect(store.get('/root/a.txt')?.baseline).toBe('rewritten by an agent')
    expect(store.isDirty('/root/a.txt')).toBe(false)
    // Atomic: one whole-buffer replacement, never a partial mutation a renderer could see mid-pass.
    expect(bufferAt('/root/a.txt').setValueCalls).toBe(1)
    store.dispose()
  })

  it('re-reads when the signal names an ancestor directory, and ignores a sibling file', async () => {
    const store = await loaded()
    disk.set('/root/a.txt', 'changed')

    store.reconcile({ paths: ['/root/b.txt'], treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    expect(store.get('/root/a.txt')?.text).toBe('one\ntwo')

    store.reconcile({ paths: ['/root'], treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    expect(store.get('/root/a.txt')?.text).toBe('changed')
    store.dispose()
  })

  it('re-reads everything when the watcher cannot say what changed', async () => {
    const store = await loaded()
    disk.set('/root/a.txt', 'changed')

    store.reconcile({ paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    expect(store.get('/root/a.txt')?.text).toBe('changed')
    store.dispose()
  })

  it('skips a dirty document entirely — it does not even read', async () => {
    const store = await loaded()
    bufferAt('/root/a.txt').type('!')
    disk.set('/root/a.txt', 'changed on disk')
    const readsBefore = disk.reads.length

    store.reconcile({ paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    expect(disk.reads.length).toBe(readsBefore)
    expect(store.get('/root/a.txt')?.text).toBe('one\ntwo!')
    expect(store.isDirty('/root/a.txt')).toBe(true)
    store.dispose()
  })

  it('drops the read when an edit lands while it is in flight', async () => {
    const store = await loaded()
    disk.set('/root/a.txt', 'changed on disk')
    disk.holdReads = true

    store.reconcile({ paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()
    bufferAt('/root/a.txt').type('!')
    disk.releaseReads()
    await tick()

    expect(store.get('/root/a.txt')?.text).toBe('one\ntwo!')
    expect(store.isDirty('/root/a.txt')).toBe(true)
    store.dispose()
  })

  // The common case by a wide margin: a sibling file changed, so every open tab in the directory
  // was named and every one of them re-read exactly what it already had.
  it('changes nothing when the re-read equals the baseline', async () => {
    const store = await loaded()
    const changed: string[] = []
    store.onChange((document) => changed.push(document.path))

    store.reconcile({ paths: ['/root'], treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()

    expect(disk.reads).toEqual(['/root/a.txt', '/root/a.txt'])
    expect(bufferAt('/root/a.txt').setValueCalls).toBe(0)
    expect(changed).toEqual([])
    store.dispose()
  })

  it('keeps the buffer when the file is deleted or is no longer readable as text', async () => {
    const store = await loaded()
    disk.remove('/root/a.txt')

    store.reconcile({ paths: ['/root/a.txt'], treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()

    expect(store.get('/root/a.txt')?.text).toBe('one\ntwo')
    expect(store.get('/root/a.txt')?.state.kind).toBe('text')
    store.dispose()
  })

  // A read that lands mid-write can cut a multi-byte character in half and see invalid UTF-8.
  // An SVG is drawn when it reads as not text, but it is text, so it is not one of the previews kept.
  it.each(['opf', 'svg'])('opens the editor once a .%s first read as not text changes to text', async (extension) => {
    disk.setContents('/root/a.txt', { kind: 'nonText', extension })
    const store = await loaded()
    expect(store.get('/root/a.txt')?.state.kind).toBe('nonText')

    disk.set('/root/a.txt', '<package/>')
    store.reconcile({ paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    expect(store.get('/root/a.txt')?.state.kind).toBe('text')
    expect(store.get('/root/a.txt')?.text).toBe('<package/>')
    expect(store.isDirty('/root/a.txt')).toBe(false)
    store.dispose()
  })

  it('leaves a non-text document as it is when the re-read is still not text', async () => {
    disk.setContents('/root/a.txt', { kind: 'nonText', extension: 'txt' })
    const store = await loaded()
    const changed: string[] = []
    store.onChange((document) => changed.push(document.path))

    store.reconcile({ paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    expect(disk.reads).toEqual(['/root/a.txt', '/root/a.txt'])
    expect(store.get('/root/a.txt')?.state.kind).toBe('nonText')
    expect(changed).toEqual([])
    store.dispose()
  })

  // A rewrite caught part-way: an empty file, or a preview's leading bytes, which decode as text.
  it.each([
    { first: { kind: 'nonText', extension: 'bin' }, partial: '' },
    { first: { kind: 'nonText', extension: 'png' }, partial: 'GIF89a' },
    { first: { kind: 'nonText', extension: 'pdf' }, partial: '%PDF-1.7' },
    { first: { kind: 'tooLarge', byteCount: 99_000_000 }, partial: '{"head": "of a large file"' },
  ] as const)('keeps a $first.kind tab off the editor when a rewrite is read part-way, as $partial', async ({ first, partial }) => {
    disk.setContents('/root/a.txt', first)
    const store = await loaded()

    disk.set('/root/a.txt', partial)
    store.reconcile({ paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    expect(store.get('/root/a.txt')?.state.kind).toBe(first.kind)
    expect(buffers.has('/root/a.txt')).toBe(false)
    store.dispose()
  })

  it('builds one buffer when two re-reads of a non-text document overlap, and none once it is forgotten', async () => {
    disk.setContents('/root/a.txt', { kind: 'nonText', extension: 'txt' })
    disk.setContents('/root/b.txt', { kind: 'nonText', extension: 'txt' })
    const store = await loaded()
    store.open('/root/b.txt')
    await tick()
    disk.set('/root/a.txt', 'a')
    disk.set('/root/b.txt', 'b')
    disk.holdReads = true
    store.reconcile({ paths: ['/root'], treeChanged: true, statusChanged: true, refsChanged: false })
    store.reconcile({ paths: ['/root'], treeChanged: true, statusChanged: true, refsChanged: false })
    await tick()
    store.forget('/root/b.txt')
    disk.releaseReads()
    await tick()

    expect(createdBuffers).toEqual(['/root/a.txt'])
    expect(store.get('/root/a.txt')?.text).toBe('a')
    store.dispose()
  })

  it('does not let a read that a save overtook write the pre-save text back', async () => {
    const store = await loaded()
    disk.holdReads = true
    store.reconcile({ paths: ['/root/a.txt'], treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    bufferAt('/root/a.txt').type('!')
    expect(await store.save('/root/a.txt')).toEqual({ outcome: 'written' })
    disk.releaseReads()
    await tick()

    expect(store.get('/root/a.txt')?.text).toBe('one\ntwo!')
    expect(store.get('/root/a.txt')?.baseline).toBe('one\ntwo!')
    store.dispose()
  })

  it('drops a load that lands after the document was forgotten and reopened', async () => {
    const store = new DocumentStore('w1', fakeBufferFor)
    disk.holdReads = true
    store.open('/root/a.txt')
    store.forget('/root/a.txt')

    disk.set('/root/a.txt', 'second read')
    disk.holdReads = false
    const reopened = store.open('/root/a.txt')
    disk.releaseReads()
    await tick()

    expect(reopened.text).toBe('second read')
    expect(reopened.state.kind).toBe('text')
    store.dispose()
  })

  it('stops listening once disposed', async () => {
    const store = await loaded()
    store.dispose()
    disk.set('/root/a.txt', 'changed')
    const readsBefore = disk.reads.length

    store.reconcile({ paths: null, treeChanged: false, statusChanged: true, refsChanged: false })
    await tick()

    expect(disk.reads.length).toBe(readsBefore)
  })
})
