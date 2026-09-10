import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangedFilesView } from '../../src/renderer/changedFiles.ts'
import type { WatchSignal } from '../../src/main/fileSystem.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'
import type { GitFileKind, GitFileStatus, WorkspaceGitStatus } from '../../src/shared/gitStatus.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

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

function fireChanged(workspaceID: string, signal: WatchSignal = { paths: null, treeChanged: false }): void {
  for (const handler of [...changedHandlers]) handler(workspaceID, signal)
}

interface Stubs {
  readonly calls: string[]
  answer: (workspaceID: string) => Promise<WorkspaceGitStatus>
}

function stubApi(stubs: Stubs): StewardXApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    workspaces: { read: () => Promise.resolve({ ok: true, workspaces: [] }), gitRepos: () => Promise.resolve([]) },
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
      list: () => Promise.resolve({ kind: 'unavailable' }),
      read: () => Promise.resolve({ kind: 'denied' }),
      pathKind: () => Promise.resolve('missing'),
      bytes: () => Promise.resolve(null),
      write: () => Promise.resolve({ outcome: 'denied' }),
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
    },
  }
}

function makeStubs(answer: (workspaceID: string) => Promise<WorkspaceGitStatus>): Stubs {
  return { calls: [], answer }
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('Not a Git Repository')

    view.dispose()
  })

  it('shows Status Unavailable rather than a false "clean tree" when the read itself failed', async () => {
    const stubs = makeStubs(() => Promise.resolve(status({ statusUnreadable: true, staged: [], unstaged: [] })))
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-files-message__title')?.textContent).toBe('Status Unavailable')

    view.dispose()
  })

  it('shows No Changes for a clean tree', async () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
    view.show(workspace())
    await tick()

    expect(view.el.querySelector('.changed-file-row[data-path="both.txt"][data-staged="true"]')).not.toBeNull()
    expect(view.el.querySelector('.changed-file-row[data-path="both.txt"][data-staged="false"]')).not.toBeNull()

    view.dispose()
  })

  it('collapses a section on a header click without touching the other section', async () => {
    const stubs = makeStubs(() =>
      Promise.resolve(status({ staged: [file({ path: 'staged.txt' })], unstaged: [file({ path: 'unstaged.txt' })] })),
    )
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
  // survey-status.md §7's badge table, pinned one kind at a time: M/A/D/R/C/T/?/!, and the five
  // colour groups (orange, green, red, blue, secondary) — copied/renamed share blue and
  // modified/typeChanged share orange and deleted/conflicted share red, exactly as Swift's
  // `ChangedFileRow` does, so each expectation below is independent of the others in the same group.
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff })
    view.show(workspace())
    await tick()

    view.el.querySelector('.changed-file-row[data-path="edited.txt"]')!.dispatchEvent(
      new MouseEvent('click', { bubbles: true }),
    )
    expect(onOpenDiff).toHaveBeenCalledWith('edited.txt', false)

    view.dispose()
  })
})

describe('refresh', () => {
  it('reads immediately on the first show for a workspace, with no debounce', () => {
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
    view.show(workspace())

    // No timer was advanced at all — a debounced first read would still be pending here.
    expect(stubs.calls).toEqual(['a'])

    view.dispose()
  })

  it('coalesces a burst of files:changed into one read, 150ms after the last one', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(() => Promise.resolve(status()))
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
    view.show(workspace({ id: 'a' }))
    await vi.advanceTimersByTimeAsync(0)

    fireChanged('other-workspace')
    await vi.advanceTimersByTimeAsync(150)
    expect(stubs.calls).toEqual(['a'])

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
    vi.stubGlobal('stewardx', stubApi(stubs))
    const view = new ChangedFilesView({ onOpenDiff: () => {} })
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
