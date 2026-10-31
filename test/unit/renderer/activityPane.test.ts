import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActivityPaneView, durationLabel, statusLabel, timeLabel } from '../../../src/renderer/activityPane.ts'
import type { StewardApi } from '../../../src/preload/preload.ts'
import type { ActivityEntry } from '../../../src/shared/activityLog.ts'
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

function entry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    id: 'e1',
    startedAt: new Date(2026, 0, 1, 9, 5, 3).getTime(),
    durationMs: 120,
    command: 'git status',
    outcome: { type: 'exited', code: 0 },
    output: '',
    repeats: 1,
    ...overrides,
  }
}

interface Stubs {
  entriesByWorkspace: Map<string, ActivityEntry[]>
  entriesCalls: string[]
  refreshHandlers: Set<() => void>
}

function makeStubs(): Stubs {
  return { entriesByWorkspace: new Map(), entriesCalls: [], refreshHandlers: new Set() }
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
      startCommands: () => Promise.resolve({ issue: '/implement-and-review-fix-loop', pullRequest: '/read-only-review' }),
      setStartCommands: () => Promise.resolve(),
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
      state: () => Promise.resolve({ running: [], attention: [] }),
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
    linear: { keyStatus: () => Promise.resolve('notConfigured' as const), saveKey: () => Promise.resolve(false), lookUp: () => Promise.resolve(null) },
    lifecycle: { onDirtyDocuments: () => () => {}, onSaveDocuments: () => () => {}, ready: () => {}, updateInstalled: () => Promise.resolve(false), onUpdateInstalled: () => () => {}, restart: () => {} },
    activity: {
      entries: (workspaceID: string) => {
        stubs.entriesCalls.push(workspaceID)
        return Promise.resolve(stubs.entriesByWorkspace.get(workspaceID) ?? [])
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

function rows(view: ActivityPaneView): HTMLElement[] {
  return [...view.el.querySelectorAll('.activity-row')] as HTMLElement[]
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

describe('ActivityPaneView', () => {
  it('starts collapsed, with just the header and no fetch', async () => {
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    await tick()

    expect(header(view).getAttribute('aria-expanded')).toBe('false')
    expect(view.el.querySelector('.activity-pane__content')?.hasAttribute('hidden')).toBe(true)
    expect(stubs.entriesCalls).toEqual([])
    view.dispose()
  })

  // MUTATION: rendering an entry count into the header (e.g. `Activity (3)`) leaves this red —
  // the collapsed header must show no count, since a badge would mean fetching while shut.
  it('the collapsed header shows no count, even with entries recorded', async () => {
    stubs.entriesByWorkspace.set('a', [entry(), entry({ id: 'e2' })])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    await tick()

    expect(header(view).textContent?.trim()).toBe('Activity')
    view.dispose()
  })

  it('expanding fetches and shows "Nothing run yet." when there are no entries', async () => {
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    header(view).click()
    await tick()

    expect(stubs.entriesCalls).toEqual(['a'])
    expect(header(view).getAttribute('aria-expanded')).toBe('true')
    expect(view.el.querySelector('.activity-pane__empty')?.textContent).toBe('Nothing run yet.')
    expect(rows(view)).toHaveLength(0)
    view.dispose()
  })

  it('renders entries in the order the main process returns them (newest first)', async () => {
    stubs.entriesByWorkspace.set('a', [
      entry({ id: 'newer', command: 'git fetch' }),
      entry({ id: 'older', command: 'git status' }),
    ])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    header(view).click()
    await tick()

    expect(rows(view).map((row) => row.querySelector('.activity-row__command')?.textContent)).toEqual([
      'git fetch',
      'git status',
    ])
    view.dispose()
  })

  it('shows a clean-exit row with no status label and a failing row with exit N, colored', async () => {
    stubs.entriesByWorkspace.set('a', [
      entry({ id: 'ok', outcome: { type: 'exited', code: 0 } }),
      entry({ id: 'bad', outcome: { type: 'exited', code: 128 } }),
    ])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    header(view).click()
    await tick()

    const [ok, bad] = rows(view)
    expect(ok!.querySelector('.activity-row__status')).toBeNull()
    expect(ok!.className).not.toContain('activity-row--failure')
    expect(bad!.querySelector('.activity-row__status')?.textContent).toBe('exit 128')
    expect(bad!.className).toContain('activity-row--failure')
    view.dispose()
  })

  it('shows no ×N for a single run, and ×N for a repeated one', async () => {
    stubs.entriesByWorkspace.set('a', [
      entry({ id: 'single', repeats: 1 }),
      entry({ id: 'repeated', repeats: 4 }),
    ])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    header(view).click()
    await tick()

    const [single, repeated] = rows(view)
    expect(single!.querySelector('.activity-row__repeats')).toBeNull()
    expect(repeated!.querySelector('.activity-row__repeats')?.textContent).toBe('×4')
    view.dispose()
  })

  it('a row discloses its output on click, and collapses again on a second click', async () => {
    stubs.entriesByWorkspace.set('a', [entry({ output: 'clean\n' })])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    header(view).click()
    await tick()

    const label = rows(view)[0]!.querySelector('.activity-row__label') as HTMLElement
    expect(rows(view)[0]!.querySelector('.activity-row__output')).toBeNull()

    label.click()
    expect(rows(view)[0]!.querySelector('.activity-row__output')?.textContent).toBe('clean\n')

    rows(view)[0]!.querySelector('.activity-row__label')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rows(view)[0]!.querySelector('.activity-row__output')).toBeNull()
    view.dispose()
  })

  it('shows "No output." for an entry with an empty output', async () => {
    stubs.entriesByWorkspace.set('a', [entry({ output: '' })])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    header(view).click()
    await tick()

    rows(view)[0]!.querySelector('.activity-row__label')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rows(view)[0]!.querySelector('.activity-row__output')?.textContent).toBe('No output.')
    view.dispose()
  })

  // MUTATION: refetching only `if (!this.loaded)` leaves this red — the second expand would
  // render the first expand's entries instead of picking up what ran in between.
  it('collapse then re-expand re-fetches, showing what ran while it was shut', async () => {
    stubs.entriesByWorkspace.set('a', [entry({ id: 'first' })])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    header(view).click() // expand
    await tick()
    expect(stubs.entriesCalls).toEqual(['a'])
    expect(rows(view).map((row) => row.querySelector('.activity-row__command')?.textContent)).toHaveLength(1)

    header(view).click() // collapse
    stubs.entriesByWorkspace.set('a', [entry({ id: 'first' }), entry({ id: 'second', command: 'git fetch' })])
    header(view).click() // re-expand
    await tick()

    expect(stubs.entriesCalls).toEqual(['a', 'a'])
    expect(rows(view).map((row) => row.querySelector('.activity-row__command')?.textContent)).toHaveLength(2)
    view.dispose()
  })

  it('re-fetches when the app returns to the foreground, but only while expanded', async () => {
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace())
    await tick()
    expect(stubs.entriesCalls).toEqual([])

    for (const cb of stubs.refreshHandlers) cb()
    await tick()
    expect(stubs.entriesCalls).toEqual([]) // still collapsed — no fetch

    header(view).click()
    await tick()
    expect(stubs.entriesCalls).toEqual(['a'])

    for (const cb of stubs.refreshHandlers) cb()
    await tick()
    expect(stubs.entriesCalls).toEqual(['a', 'a'])
    view.dispose()
  })

  it('switching workspace while expanded re-fetches for the new one', async () => {
    stubs.entriesByWorkspace.set('a', [entry({ id: 'from-a' })])
    stubs.entriesByWorkspace.set('b', [entry({ id: 'from-b' })])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace({ id: 'a' }))
    header(view).click()
    await tick()
    expect(rows(view).map((row) => row.querySelector('.activity-row__command')?.textContent)).toHaveLength(1)

    view.show(workspace({ id: 'b', name: 'other', path: '/other' }))
    await tick()

    expect(stubs.entriesCalls).toEqual(['a', 'b'])
    view.dispose()
  })

  // `show()` clears the open-row set on every workspace switch. Both workspaces' single entry uses `entry()`'s default id ('e1') on purpose — the
  // scenario the guard exists for is two unrelated entries that happen to share an id, not two
  // rows of the same run.
  it('switching workspace collapses a row left open, even when the new entry shares its id', async () => {
    stubs.entriesByWorkspace.set('a', [entry({ output: 'from a\n' })])
    stubs.entriesByWorkspace.set('b', [entry({ output: 'from b\n' })])
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.show(workspace({ id: 'a' }))
    header(view).click()
    await tick()
    rows(view)[0]!.querySelector('.activity-row__label')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(rows(view)[0]!.querySelector('.activity-row__output')?.textContent).toBe('from a\n')

    view.show(workspace({ id: 'b', name: 'other', path: '/other' }))
    await tick()

    expect(rows(view)[0]!.querySelector('.activity-row__output')).toBeNull()
    view.dispose()
  })

  it('dispose removes the pane from the document', () => {
    const view = new ActivityPaneView()
    document.body.append(view.el)
    view.dispose()
    expect(document.querySelector('.activity-pane')).toBeNull()
  })
})

describe('durationLabel', () => {
  it('shows milliseconds under one second', () => {
    expect(durationLabel(42)).toBe('42ms')
  })

  it('shows one decimal place of seconds at or above one second', () => {
    expect(durationLabel(1234)).toBe('1.2s')
  })

  // MUTATION: widening the boundary from `< 1000` to `<= 1000` leaves this red — exactly 1000ms
  // would then render as `1000ms` instead of crossing into the seconds format.
  it('crosses to the seconds format at exactly 1000ms, not just past it', () => {
    expect(durationLabel(1000)).toBe('1.0s')
  })
})

describe('statusLabel', () => {
  it('is empty for a clean exit', () => {
    expect(statusLabel({ type: 'exited', code: 0 })).toBe('')
  })

  it('reports the exit code otherwise', () => {
    expect(statusLabel({ type: 'exited', code: 1 })).toBe('exit 1')
  })

  it('reports launchFailed and timedOut by name', () => {
    expect(statusLabel({ type: 'launchFailed' })).toBe('launch failed')
    expect(statusLabel({ type: 'timedOut' })).toBe('timed out')
  })
})

describe('timeLabel', () => {
  it('formats as zero-padded local HH:MM:SS', () => {
    const at = new Date(2026, 0, 1, 9, 5, 3)
    expect(timeLabel(at.getTime())).toBe('09:05:03')
  })
})
