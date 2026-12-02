import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangedFilesView, DEBOUNCE_MS, type ChangedFilesOptions } from '../../../src/renderer/changedFiles.ts'
import { changedFileRow } from '../../../src/renderer/changedFileRow.ts'
import type { WatchSignal } from '../../../src/shared/fileSystem.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { GitLog } from '../../../src/shared/gitLog.ts'
import type { GitNetworkOutcome, GitWriteOutcome } from '../../../src/shared/gitNetwork.ts'
import type { GitFileKind, GitFileStatus, WorkspaceGitStatus } from '../../../src/shared/gitStatus.ts'
import { workspace as makeWorkspace } from '../helpers/workspace.ts'
import { stubStewardApi } from '../helpers/stewardApi.ts'
import { descriptionOf, getByRole, getByText, nameOf, queryAllByRole, queryByRole, queryByText } from '../helpers/query.ts'

function tick(): Promise<void> {
  return vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0).then(() => {}) : new Promise((resolve) => setTimeout(resolve, 0))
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

const MAIN = { type: 'named', name: 'main' } as const

function file(overrides: Partial<GitFileStatus> = {}): GitFileStatus {
  return { kind: 'modified', path: 'a.txt', originalPath: null, pathIsValid: true, ...overrides }
}

const COMMIT = { subject: 's', message: 's', author: 'me', date: '2026-01-01T00:00:00Z', pushed: true, tags: [], branchOnly: false }

function log(hashChars: string[], hasMore = false): GitLog {
  return { commits: hashChars.map((char) => ({ ...COMMIT, hash: char.repeat(40) })), hasMore, upstream: null, base: null }
}

/** A section header: its name ends in the row count. */
const SECTION = /\(\d+\)$/

function commitRow(view: ChangedFilesView, char: string): HTMLElement {
  return getByRole(view.el, 'button', { name: new RegExp(`${char.repeat(7)}$`) })
}

let changedHandlers: Set<(workspaceID: string, signal: WatchSignal) => void>

const BOTH: WatchSignal = { paths: null, treeChanged: false, statusChanged: true, refsChanged: true }
const STATUS_ONLY: WatchSignal = { paths: ['/root/src/a.ts'], treeChanged: false, statusChanged: true, refsChanged: false }
const REFS_ONLY: WatchSignal = { paths: [], treeChanged: false, statusChanged: false, refsChanged: true }
const NEITHER: WatchSignal = { paths: ['/root/node_modules/x.js'], treeChanged: false, statusChanged: false, refsChanged: false }

function fireChanged(workspaceID: string, signal: WatchSignal = BOTH): void {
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
  readonly logLimits: number[]
}

function stubApi(stubs: Stubs): StewardApi {
  const network = (kind: NetworkCall['kind']) => (workspaceID: string) => {
    stubs.networkCalls.push({ kind, workspaceID })
    return stubs.networkAnswer()
  }
  return stubStewardApi({
    files: {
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
      log: (_id, limit) => {
        stubs.logLimits.push(limit)
        return Promise.resolve(stubs.logAnswer ?? log([]))
      },
      fetch: network('fetch'),
      pull: network('pull'),
      push: network('push'),
    },
  })
}

function makeStubs(
  answer: WorkspaceGitStatus | ((workspaceID: string) => Promise<WorkspaceGitStatus>),
  writeAnswer: () => Promise<GitWriteOutcome> = () => Promise.resolve({ ok: true }),
  networkAnswer: () => Promise<GitNetworkOutcome> = () => Promise.resolve({ ok: true }),
): Stubs {
  const read = typeof answer === 'function' ? answer : () => Promise.resolve(answer)
  return { calls: [], answer: read, writes: [], writeAnswer, networkCalls: [], networkAnswer, logLimits: [] }
}

const views: ChangedFilesView[] = []

/** Builds the view on `stubs`, attached to the document so focus can be read, and shows workspace `id`. */
async function mount(stubs: Stubs, callbacks: Partial<ChangedFilesOptions> = {}, id = 'a'): Promise<ChangedFilesView> {
  vi.stubGlobal('steward', stubApi(stubs))
  const view = new ChangedFilesView({ onOpenDiff: () => {}, onOpenCommitDiff: () => {}, onOpenSource: () => {}, ...callbacks })
  views.push(view)
  document.body.append(view.el)
  view.show(makeWorkspace({ id, name: 'project', path: '/root' }))
  await tick()
  return view
}

beforeEach(() => {
  changedHandlers = new Set()
})

afterEach(() => {
  for (const view of views.splice(0)) view.dispose()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function menuItemLabels(): string[] {
  return queryAllByRole(document.body, 'menuitem').map((el) => el.textContent ?? '')
}

function clickMenuItem(label: string): void {
  getByRole(document.body, 'menuitem', { name: label }).click()
}

function openMenu(view: ChangedFilesView, path: string, staged: boolean): void {
  view.el
    .querySelector(`[data-path="${path}"][data-side="${staged ? 'staged' : 'unstaged'}"]`)!
    .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
}

function alertDialog(view: ChangedFilesView): HTMLElement {
  return getByRole(view.el, 'alertdialog')
}

function alertButton(view: ChangedFilesView, label: string): void {
  getByRole(alertDialog(view), 'button', { name: label }).click()
}

function openBranchMenu(view: ChangedFilesView): void {
  getByRole(view.el, 'group', { name: 'Branch' }).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
}

describe('the four states', () => {
  it('renders blank — no message, no rows — until the first read for the workspace lands', async () => {
    let release: ((s: WorkspaceGitStatus) => void) | null = null
    const view = await mount(makeStubs(() => new Promise((resolve) => (release = resolve))))

    expect(view.el.querySelector('.changed-files__content')?.children).toHaveLength(0)

    release!(status())
    await tick()
    expect(getByRole(view.el, 'status').textContent).toBe('No Changes')
  })

  it.each([
    { name: 'Not a Git Repository when the workspace is not inside a repository', result: status({ repositoryRoot: null }), title: 'Not a Git Repository' },
    { name: 'Status Unavailable rather than a false "clean tree" when the read itself failed', result: status({ statusUnreadable: true }), title: 'Status Unavailable' },
  ])('shows $name', async ({ result, title }) => {
    const view = await mount(makeStubs(result))
    expect(getByRole(view.el, 'status').textContent).toBe(title)
  })

  it('shows the Commits section under No Changes', async () => {
    const stubs = makeStubs(status())
    stubs.logAnswer = log(['a'])
    const view = await mount(stubs)

    expect(getByRole(view.el, 'status').textContent).toBe('No Changes')
    expect(getByRole(view.el, 'button', { name: 'Commit history (1)' })).not.toBeNull()
  })
})

describe('refresh', () => {
  it('coalesces a burst of files:changed into one read, 150ms after the last one', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(status())
    await mount(stubs)
    expect(stubs.calls).toEqual(['a'])

    fireChanged('a')
    await vi.advanceTimersByTimeAsync(100)
    expect(stubs.calls).toEqual(['a'])

    fireChanged('a') // resets the 150ms window
    await vi.advanceTimersByTimeAsync(100)
    expect(stubs.calls).toEqual(['a'])

    await vi.advanceTimersByTimeAsync(50)
    expect(stubs.calls).toEqual(['a', 'a'])
  })

  it('ignores a signal for another workspace or one that changes neither status nor refs, then reads for the next one that does', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(status())
    await mount(stubs)

    fireChanged('other-workspace')
    fireChanged('a', NEITHER)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(stubs.calls).toEqual(['a'])

    fireChanged('a', STATUS_ONLY)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(stubs.calls).toEqual(['a', 'a'])
  })

  // The log is read once at show; a second read means the signal burst was taken as a ref move.
  it.each([
    { name: 'a status-only change: status, not the log', burst: [STATUS_ONLY], logReads: 1 },
    { name: 'a ref move with no status change: both', burst: [REFS_ONLY], logReads: 2 },
    { name: 'a burst whose last signal moved no ref: both', burst: [BOTH, STATUS_ONLY], logReads: 2 },
  ])('re-reads, for $name', async ({ burst, logReads }) => {
    vi.useFakeTimers()
    const stubs = makeStubs(status())
    await mount(stubs)

    for (const signal of burst) fireChanged('a', signal)
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(stubs.calls).toEqual(['a', 'a'])
    expect(stubs.logLimits).toEqual(Array(logReads).fill(50))
  })

  it('re-reads status and the log from the branch header refresh button, keeping keyboard focus on it', async () => {
    const stubs = makeStubs(status({ branch: MAIN }))
    const view = await mount(stubs)

    const before = getByRole(getByRole(view.el, 'group', { name: 'Branch' }), 'button', { name: 'Refresh' })
    before.focus()
    before.click()
    await tick()
    expect(stubs.calls).toEqual(['a', 'a'])
    expect(stubs.logLimits).toEqual([50, 50])
    const after = getByRole(view.el, 'button', { name: 'Refresh' })
    expect(after).not.toBe(before)
    expect(document.activeElement).toBe(after)
  })

  it('drops a read for a workspace switched away from, so it cannot land on the one switched into', async () => {
    const resolvers = new Map<string, (s: WorkspaceGitStatus) => void>()
    const view = await mount(makeStubs((id) => new Promise((resolve) => resolvers.set(id, resolve))))
    view.show(makeWorkspace({ id: 'b', name: 'project', path: '/root' }))
    await tick()

    resolvers.get('a')!(status({ staged: [file({ path: 'from-a.txt' })] }))
    await tick()
    expect(queryByText(view.el, 'from-a.txt')).toBeNull()

    resolvers.get('b')!(status())
    await tick()
    expect(getByRole(view.el, 'status').textContent).toBe('No Changes')
  })
})

describe('focus across a redraw', () => {
  it('keeps keyboard focus on the same commit row and section header', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(status({ unstaged: [file()] }))
    stubs.logAnswer = log(['a', 'b'])
    const view = await mount(stubs)

    const before = commitRow(view, 'b')
    before.focus()
    fireChanged('a')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    const after = commitRow(view, 'b')
    expect(after).not.toBe(before)
    expect(document.activeElement).toBe(after)

    const header = getByRole(view.el, 'button', { name: 'Unstaged (1)' })
    header.focus()
    header.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    const newHeader = getByRole(view.el, 'button', { name: 'Unstaged (1)' })
    expect(newHeader.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(newHeader)

    const historyHeader = getByRole(view.el, 'button', { name: 'Commit history (2)' })
    historyHeader.focus()
    historyHeader.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(document.activeElement).not.toBe(historyHeader)
    expect(document.activeElement).toBe(getByRole(view.el, 'button', { name: 'Commit history (2)' }))
  })

  it('focuses the row now in its place when the focused one is not drawn again', async () => {
    vi.useFakeTimers()
    const stubs = makeStubs(status())
    stubs.logAnswer = log(['a'], true)
    const view = await mount(stubs)

    // The last page: Load more is gone, and the commit before it takes focus.
    stubs.logAnswer = log(['a', 'b'])
    const more = getByRole(view.el, 'button', { name: 'Load more' })
    more.focus()
    more.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await tick()
    expect(queryByRole(view.el, 'button', { name: 'Load more' })).toBeNull()
    expect(document.activeElement).toBe(commitRow(view, 'b'))

    // An amended commit: a new hash in the same place.
    stubs.logAnswer = log(['a', 'c'])
    fireChanged('a')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)
    expect(document.activeElement).toBe(commitRow(view, 'c'))
  })

  it('does not put focus back on a row under an open alert', async () => {
    const view = await mount(makeStubs(status({ unstaged: [file()] })))

    getByRole(view.el, 'button', { name: 'Unstaged (1)' }).focus()
    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    expect(queryByRole(view.el, 'alertdialog')).not.toBeNull()
    expect(view.el.contains(document.activeElement)).toBe(false)
  })
})

describe('the two sections', () => {
  it.each([
    { staged: [file({ path: 'both.txt' })], unstaged: [file({ path: 'both.txt' })], headers: ['Staged (1)', 'Unstaged (1)'] },
    { staged: [], unstaged: [file({ path: 'one.txt' }), file({ path: 'two.txt' })], headers: ['Unstaged (2)'] },
  ])('shows $headers, staged first, each row in its own section', async ({ staged, unstaged, headers }) => {
    const view = await mount(makeStubs(status({ staged, unstaged })))

    expect(queryAllByRole(view.el, 'button', { name: SECTION }).map((header) => header.textContent)).toEqual(headers)
    for (const one of staged) getByText(getByRole(view.el, 'list', { name: 'Staged' }), one.path)
    for (const one of unstaged) getByText(getByRole(view.el, 'list', { name: 'Unstaged' }), one.path)
  })

  it('collapses a section on a header click without touching the other section', async () => {
    const view = await mount(makeStubs(status({ staged: [file({ path: 'staged.txt' })], unstaged: [file({ path: 'unstaged.txt' })] })))

    const stagedHeader = (): Element => getByRole(view.el, 'button', { name: 'Staged (1)' })
    stagedHeader().dispatchEvent(new MouseEvent('click', { bubbles: true }))

    expect(queryByText(view.el, 'staged.txt')).toBeNull()
    expect(queryByText(view.el, 'unstaged.txt')).not.toBeNull()
    // A fresh query: `render()` rebuilds the section, so the header clicked above is a detached node now.
    expect(stagedHeader().getAttribute('aria-expanded')).toBe('false')
  })
})

describe('row content', () => {
  it.each<{ kind: GitFileKind; label: string; letter: string; colorClass: string }>([
    { kind: 'modified', label: 'Modified', letter: 'M', colorClass: 'changed-file-row__badge--modified' },
    { kind: 'added', label: 'Added', letter: 'A', colorClass: 'changed-file-row__badge--added' },
    { kind: 'deleted', label: 'Deleted', letter: 'D', colorClass: 'changed-file-row__badge--deleted' },
    { kind: 'renamed', label: 'Renamed', letter: 'R', colorClass: 'changed-file-row__badge--renamed' },
    { kind: 'copied', label: 'Copied', letter: 'C', colorClass: 'changed-file-row__badge--renamed' },
    { kind: 'typeChanged', label: 'Type changed', letter: 'T', colorClass: 'changed-file-row__badge--modified' },
    { kind: 'untracked', label: 'Untracked', letter: '?', colorClass: 'changed-file-row__badge--untracked' },
    { kind: 'conflicted', label: 'Conflicted', letter: '!', colorClass: 'changed-file-row__badge--deleted' },
  ])('shows "$letter" with class $colorClass for a $kind row', ({ kind, label, letter, colorClass }) => {
    const badge = getByRole(changedFileRow(file({ kind }), 'unstaged', () => {}, null), 'img', { name: label })
    expect(badge.textContent).toBe(letter)
    expect(badge.className).toContain(colorClass)
  })

  it.each([
    { name: 'the original path for a rename', status: file({ kind: 'renamed', path: 'new.ts', originalPath: 'old.ts' }), label: 'Renamed new.ts', secondary: '← old.ts' },
    { name: 'the containing directory', status: file({ path: 'src/util.ts' }), label: 'Modified util.ts', secondary: 'src' },
    { name: 'nothing at the repo root', status: file({ path: 'root.txt' }), label: 'Modified root.txt', secondary: '' },
  ])('describes a row with $name', ({ status: one, label, secondary }) => {
    const row = changedFileRow(one, 'unstaged', () => {}, null)
    document.body.append(row)
    expect(nameOf(row)).toBe(label)
    expect(descriptionOf(row)).toBe(secondary)
    row.remove()
  })

  it('calls onOpenDiff with the path and side on a click, and not for a dim non-UTF-8 row', async () => {
    const onOpenDiff = vi.fn()
    const view = await mount(makeStubs(status({ unstaged: [file({ path: 'edited.txt' }), file({ path: 'bad.txt', pathIsValid: false })] })), { onOpenDiff })

    view.el.querySelector('[data-path="bad.txt"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onOpenDiff).not.toHaveBeenCalled()
    getByText(view.el, 'edited.txt').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onOpenDiff).toHaveBeenCalledWith('edited.txt', 'unstaged')
  })
})

describe('context menu', () => {
  // Pinned as whole arrays so a reorder fails, not merely "contains the same labels".
  it('lists Open Source (only for an openable row), Stage or Unstage, then Discard Changes…', async () => {
    const view = await mount(makeStubs(status({
      staged: [file({ path: 'staged.txt' })],
      unstaged: [file({ path: 'unstaged.txt' }), file({ kind: 'deleted', path: 'gone.txt' })],
    })))

    openMenu(view, 'unstaged.txt', false)
    expect(menuItemLabels()).toEqual(['Open Source', 'Stage', 'Discard Changes…'])
    openMenu(view, 'staged.txt', true)
    expect(menuItemLabels()).toEqual(['Open Source', 'Unstage', 'Discard Changes…'])
    openMenu(view, 'gone.txt', false)
    expect(menuItemLabels()).toEqual(['Stage', 'Discard Changes…'])
  })

  it('Open Source calls the callback with the repo-root-resolved absolute path, not a git call', async () => {
    const onOpenSource = vi.fn()
    const stubs = makeStubs(status({ unstaged: [file({ path: 'src/a.txt' })] }))
    const view = await mount(stubs, { onOpenSource })

    openMenu(view, 'src/a.txt', false)
    clickMenuItem('Open Source')

    expect(onOpenSource).toHaveBeenCalledWith('/root/src/a.txt')
    expect(stubs.writes).toEqual([])
  })

  // The gate is `pathIsValid`, not the row's `!dim` (`isDiffViewable`): an untracked-directory row
  // is dim but has a valid path, and stage/discard both work on it.
  it('attaches no menu at all for a non-UTF-8 path, but does for a dim untracked directory', async () => {
    const view = await mount(makeStubs(status({ unstaged: [file({ path: 'bad.txt', pathIsValid: false }), file({ kind: 'untracked', path: 'newDir/' })] })))

    openMenu(view, 'bad.txt', false)
    expect(queryByRole(document.body, 'menu')).toBeNull()
    openMenu(view, 'newDir/', false)
    expect(menuItemLabels()).toEqual(['Stage', 'Discard Changes…'])
  })
})

describe('stage, unstage, discard', () => {
  it.each([
    { label: 'Stage', staged: false, kind: 'stage' },
    { label: 'Unstage', staged: true, kind: 'unstage' },
  ] as const)('$label runs on click, with no confirmation, then re-reads status', async ({ label, staged, kind }) => {
    const stubs = makeStubs(status(staged ? { staged: [file()] } : { unstaged: [file()] }))
    const view = await mount(stubs)

    openMenu(view, 'a.txt', staged)
    clickMenuItem(label)
    await tick()

    expect(stubs.writes).toEqual([{ kind, workspaceID: 'a', path: 'a.txt' }])
    expect(stubs.calls).toEqual(['a', 'a'])
    expect(queryByRole(view.el, 'alertdialog')).toBeNull()
  })

  it.each([
    { name: 'the Cancel button', cancel: (view: ChangedFilesView) => alertButton(view, 'Cancel') },
    { name: 'Escape', cancel: () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) },
  ])('asks before discarding, and $name dismisses it without a discard', async ({ cancel }) => {
    const stubs = makeStubs(status({ unstaged: [file()] }))
    const view = await mount(stubs)

    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    expect(getByText(alertDialog(view), 'Discard changes to “a.txt”?')).not.toBeNull()
    expect(stubs.writes).toEqual([])

    cancel(view)
    expect(queryByRole(view.el, 'alertdialog')).toBeNull()
    expect(stubs.writes).toEqual([])
  })

  it.each([
    { name: 'an unstaged change', one: file(), staged: false, message: 'This reverts your uncommitted changes to “a.txt”. This can\'t be undone.' },
    { name: 'the staged half, which drops the unstaged half too', one: file(), staged: true, message: 'This restores “a.txt” to the last commit, discarding both its staged and unstaged changes. This can\'t be undone.' },
    { name: 'a staged new file', one: file({ kind: 'added' }), staged: true, message: '“a.txt” is a new file. Discarding unstages and permanently deletes it. This can\'t be undone.' },
    { name: 'an untracked file', one: file({ kind: 'untracked' }), staged: false, message: '“a.txt” is untracked. Discarding permanently deletes it. This can\'t be undone.' },
  ])('warns exactly what a discard of $name loses', async ({ one, staged, message }) => {
    const view = await mount(makeStubs(status(staged ? { staged: [one] } : { unstaged: [one] })))

    openMenu(view, 'a.txt', staged)
    clickMenuItem('Discard Changes…')

    expect(getByText(alertDialog(view), message)).not.toBeNull()
  })

  it.each([false, true])('confirming a discard (staged: %s) sends the row and its side, then re-reads status', async (staged) => {
    const stubs = makeStubs(status(staged ? { staged: [file()] } : { unstaged: [file()] }))
    const view = await mount(stubs)

    openMenu(view, 'a.txt', staged)
    clickMenuItem('Discard Changes…')
    alertButton(view, 'Discard')
    await tick()

    expect(stubs.writes).toEqual([{ kind: 'discard', workspaceID: 'a', status: file(), staged }])
    expect(stubs.calls).toEqual(['a', 'a'])
  })

  it.each([
    { name: "git's own message on a failed write", writeAnswer: () => Promise.resolve({ ok: false as const, message: 'Could not stage file:\nfatal: pathspec did not match' }), message: 'Could not stage file:\nfatal: pathspec did not match' },
    { name: 'a rejected bridge call, not an unhandled rejection', writeAnswer: () => Promise.reject(new Error('bridge exploded')), message: 'Could not stage file: the request failed.' },
  ])('shows "Operation Failed" with $name, and does not re-read', async ({ writeAnswer, message }) => {
    const stubs = makeStubs(status({ unstaged: [file()] }), writeAnswer)
    const view = await mount(stubs)

    openMenu(view, 'a.txt', false)
    clickMenuItem('Stage')
    await tick()

    expect(getByText(alertDialog(view), 'Operation Failed')).not.toBeNull()
    expect(getByText(alertDialog(view), /^Could not stage file:/).textContent).toBe(message)
    expect(stubs.calls).toEqual(['a'])
  })

  it('does not refresh a workspace switched away from while its write was in flight', async () => {
    const stubs = makeStubs((id) => Promise.resolve(id === 'b' ? status() : status({ unstaged: [file()] })))
    const view = await mount(stubs)

    openMenu(view, 'a.txt', false)
    clickMenuItem('Stage') // the write's own promise resolves only after a tick
    view.show(makeWorkspace({ id: 'b', name: 'project', path: '/root' }))
    await tick()
    await tick()

    expect(stubs.writes).toHaveLength(1)
    expect(stubs.calls).toEqual(['a', 'b'])
  })

  // `render()` clears `contentEl` on every status read, so an alert living there would vanish.
  it('keeps the open confirm alert across a status re-read that lands while it is up', async () => {
    vi.useFakeTimers()
    const view = await mount(makeStubs(status({ unstaged: [file()] })))

    openMenu(view, 'a.txt', false)
    clickMenuItem('Discard Changes…')
    fireChanged('a')
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS)

    expect(getByText(alertDialog(view), 'Discard changes to “a.txt”?')).not.toBeNull()
  })
})

describe('branch header', () => {
  // A failed read always carries `branch: unknown`; only the second, otherwise-impossible row can
  // catch a dropped explicit `statusUnreadable` check.
  it.each([
    { name: 'the unknown branch', result: status() },
    { name: 'an unreadable status, even with a branch', result: status({ statusUnreadable: true, branch: MAIN }) },
  ])('shows nothing for $name — a failure never looks like a branch', async ({ result }) => {
    const view = await mount(makeStubs(result))
    expect(queryByRole(view.el, 'group', { name: 'Branch' })).toBeNull()
  })

  it.each([
    { aheadCount: 0, behindCount: 0, title: 'Current branch: main', badges: [] },
    { aheadCount: 2, behindCount: 0, title: 'Current branch: main — 2 un-pushed commits', badges: ['2 ahead'] },
    { aheadCount: 0, behindCount: 3, title: 'Current branch: main — 3 to pull', badges: ['3 behind'] },
    { aheadCount: 1, behindCount: 3, title: 'Current branch: main — 1 un-pushed commit, 3 to pull', badges: ['1 ahead', '3 behind'] },
  ])('shows badges $badges and the tooltip "$title" for $aheadCount ahead, $behindCount behind', async ({ aheadCount, behindCount, title, badges }) => {
    const view = await mount(makeStubs(status({ branch: MAIN, aheadCount, behindCount })))

    const header = getByRole(view.el, 'group', { name: 'Branch' })
    expect(getByText(header, 'main')).not.toBeNull()
    expect(header.getAttribute('title')).toBe(title)
    expect(queryAllByRole(header, 'img').map(nameOf)).toEqual(badges)
  })

  it('shows "detached HEAD" for a detached branch, with no context menu attached at all', async () => {
    const view = await mount(makeStubs(status({ branch: { type: 'detached' } })))

    expect(getByText(getByRole(view.el, 'group', { name: 'Branch' }), 'detached HEAD')).not.toBeNull()
    openBranchMenu(view)
    expect(queryByRole(document.body, 'menu')).toBeNull()
  })
})

describe('branch header context menu', () => {
  it('offers Fetch, Pull, Push in that order, each running its own command', async () => {
    const stubs = makeStubs(status({ branch: MAIN }))
    const view = await mount(stubs)

    openBranchMenu(view)
    expect(menuItemLabels()).toEqual(['Fetch', 'Pull', 'Push'])
    for (const label of ['Fetch', 'Pull', 'Push']) {
      openBranchMenu(view)
      clickMenuItem(label)
      await tick()
    }

    expect(stubs.networkCalls).toEqual([
      { kind: 'fetch', workspaceID: 'a' },
      { kind: 'pull', workspaceID: 'a' },
      { kind: 'push', workspaceID: 'a' },
    ])
  })

  it('shows a spinner instead of the badges, and disables all three items, while one is in flight', async () => {
    let release: ((o: GitNetworkOutcome) => void) | null = null
    const stubs = makeStubs(status({ branch: MAIN, aheadCount: 1 }), undefined, () => new Promise((resolve) => (release = resolve)))
    const view = await mount(stubs)

    openBranchMenu(view)
    clickMenuItem('Fetch')
    await tick()

    expect(queryByRole(view.el, 'progressbar')).not.toBeNull()
    expect(queryByRole(view.el, 'img', { name: /ahead$/ })).toBeNull()

    openBranchMenu(view)
    const items = queryAllByRole(document.body, 'menuitem')
    expect(items.map((el) => el.getAttribute('aria-disabled'))).toEqual(['true', 'true', 'true'])
    // Reading as disabled is not enough: a click must also do nothing.
    getByRole(document.body, 'menuitem', { name: 'Push' }).dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await tick()
    expect(stubs.networkCalls).toEqual([{ kind: 'fetch', workspaceID: 'a' }])

    release!({ ok: true })
    await tick()
  })

  // `gitQueue` is app-wide, so the new workspace's own action would queue behind the old one anyway,
  // but the header must not show the old workspace's spinner and disabled menu meanwhile.
  it('does not carry an in-flight spinner or a disabled menu over to a workspace switched into', async () => {
    let release: ((o: GitNetworkOutcome) => void) | null = null
    const stubs = makeStubs(
      (id) => Promise.resolve(status({ branch: { type: 'named', name: id === 'a' ? 'main' : 'other' } })),
      undefined,
      () => new Promise((resolve) => (release = resolve)),
    )
    const view = await mount(stubs)

    openBranchMenu(view)
    clickMenuItem('Fetch')
    await tick()
    expect(queryByRole(view.el, 'progressbar')).not.toBeNull()

    view.show(makeWorkspace({ id: 'b', name: 'project', path: '/root' }))
    await tick()

    expect(queryByRole(view.el, 'progressbar')).toBeNull()
    expect(getByText(getByRole(view.el, 'group', { name: 'Branch' }), 'other')).not.toBeNull()
    openBranchMenu(view)
    expect(queryAllByRole(document.body, 'menuitem').map((el) => el.getAttribute('aria-disabled'))).toEqual([null, null, null])

    release!({ ok: true })
    await tick()
  })

  it('shows the "Operation Failed" alert with the outcome message on a failed push', async () => {
    const stubs = makeStubs(status({ branch: MAIN }), undefined, () => Promise.resolve({ ok: false, message: 'Could not push:\nrejected' }))
    const view = await mount(stubs)

    openBranchMenu(view)
    clickMenuItem('Push')
    await tick()

    expect(getByText(alertDialog(view), 'Operation Failed')).not.toBeNull()
    expect(getByText(alertDialog(view), /^Could not push:/).textContent).toBe('Could not push:\nrejected')
    alertButton(view, 'OK')
    expect(queryByRole(view.el, 'alertdialog')).toBeNull()
  })

  it('re-reads status and the log after a successful action, so a fresh ahead count replaces the stale one', async () => {
    let readCount = 0
    const stubs = makeStubs(() => {
      readCount += 1
      return Promise.resolve(status({ branch: MAIN, aheadCount: readCount === 1 ? 1 : 0 }))
    })
    const view = await mount(stubs)
    expect(queryByRole(view.el, 'img', { name: /ahead$/ })).not.toBeNull()

    openBranchMenu(view)
    clickMenuItem('Fetch')
    await tick()

    expect(stubs.calls).toEqual(['a', 'a'])
    expect(stubs.logLimits).toEqual([50, 50])
    expect(queryByRole(view.el, 'img', { name: /ahead$/ })).toBeNull()
  })
})
