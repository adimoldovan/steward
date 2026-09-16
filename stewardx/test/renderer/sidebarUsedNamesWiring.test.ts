import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * MAJ-2 / Ruling P6-R32: the sheet's own `loadUsedNames` type (`NewWorktreeSheetOptions`) is
 * `() => Promise<UsedNames>`, so `null` — "could not tell" — has a legal place to go, with no
 * promise that never settles standing in for it. That type is gated by `newWorktreeSheet.test.ts`;
 * what's missing is proof the *production* call site actually hands the sheet that value, rather
 * than collapsing it into an asserted-empty `Set` before the sheet ever sees it. Proven by mocking
 * `openNewWorktreeSheet` itself, capturing the `loadUsedNames` the sidebar passes it, and calling
 * that function directly — the naive `.then((n) => new Set(n ?? []))` adapter this guards against
 * left every other test in the suite green (it round-trips through `classifyWorktreeName`, which
 * cannot tell `null` from an empty `Set` apart — see the report's §7.3).
 */
const { openSpy } = vi.hoisted(() => ({ openSpy: vi.fn((_options: unknown) => () => {}) }))
vi.mock('../../src/renderer/newWorktreeSheet.ts', () => ({ openNewWorktreeSheet: openSpy }))

import { GitRepoIDStore } from '../../src/renderer/gitRepoIDs.ts'
import { SidebarView } from '../../src/renderer/sidebar.ts'
import type { NewWorktreeSheetOptions } from '../../src/renderer/newWorktreeSheet.ts'
import type { StewardXApi } from '../../src/preload/preload.ts'
import type { Workspace } from '../../src/shared/workspace.ts'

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
    workStatus: null,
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

function stubApi(usedNames: () => Promise<string[] | null>): StewardXApi {
  return {
    versions: { electron: '1', node: '1', chrome: '1' },
    home: '/Users/test',
    dialog: {
      chooseFolder: () => Promise.resolve(null),
      chooseTextFile: () => Promise.resolve(null),
    },
    workspaces: {
      read: () => Promise.resolve({ ok: true, workspaces: [workspace()] }),
      gitRepos: () => Promise.resolve([]),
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
      onAutoPullChanged: () => () => {},
      mutate: () => Promise.resolve({ outcome: 'refused' }),
      confirmRemove: () => Promise.resolve(false),
      onSelect: () => () => {},
      onChanged: () => () => {},
    },
    worktrees: {
      create: () => Promise.resolve(null),
      quickCreate: () => Promise.resolve(null),
      rename: () => Promise.resolve(null),
      usedNames,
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
      fetch: () => Promise.resolve({ ok: true as const }),
      pull: () => Promise.resolve({ ok: true as const }),
      push: () => Promise.resolve({ ok: true as const }),
    },
    external: { openInVSCode: () => {}, openInITerm: () => {}, openOnGitHub: () => {}, openPullRequest: () => {}, openURL: () => {} },
    remoteLists: { issues: () => Promise.resolve({ status: 'ok' as const, items: [] }), issuesBrowseURL: () => Promise.resolve(null), pullRequests: () => Promise.resolve({ status: 'ok' as const, items: [] }), pullRequestsBrowseURL: () => Promise.resolve(null), onRefresh: () => () => {} },
    activity: { entries: () => Promise.resolve([]), onRefresh: () => () => {} },
  }
}

const stores: GitRepoIDStore[] = []

afterEach(() => {
  openSpy.mockClear()
  for (const store of stores.splice(0)) store.dispose()
  vi.unstubAllGlobals()
})

async function openSheetWith(usedNames: () => Promise<string[] | null>): Promise<NewWorktreeSheetOptions> {
  vi.stubGlobal('stewardx', stubApi(usedNames))
  const store = new GitRepoIDStore()
  stores.push(store)
  const sidebar = new SidebarView(() => {}, store)
  await sidebar.ready
  sidebar.el.querySelector('.sidebar-add-worktree')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  expect(openSpy).toHaveBeenCalledTimes(1)
  return openSpy.mock.calls[0]![0] as NewWorktreeSheetOptions
}

describe('the New Worktree sheet’s loadUsedNames wiring', () => {
  it('resolves null when worktrees.usedNames resolves null — "could not tell" reaches the sheet unmodified', async () => {
    const options = await openSheetWith(() => Promise.resolve(null))
    await expect(options.loadUsedNames()).resolves.toBeNull()
  })

  it('resolves the real set when worktrees.usedNames resolves an array', async () => {
    const options = await openSheetWith(() => Promise.resolve(['main', 'dev']))
    await expect(options.loadUsedNames()).resolves.toEqual(new Set(['main', 'dev']))
  })
})
