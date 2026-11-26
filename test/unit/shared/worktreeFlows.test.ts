import { describe, expect, it } from 'vitest'
import { until } from '../helpers/wait.ts'
import type { GitWriteOutcome } from '../../../src/shared/gitNetwork.ts'
import { relativeTo, standardize } from '../../../src/shared/filePath.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'
import {
  noRepositoryMessage,
  subpath,
  WorktreeFlows,
  worktreeContainer,
  type NewWorktreeSource,
  type StoreOutcome,
  type WorktreeFlowDeps,
  type WorktreeStore,
} from '../../../src/shared/worktreeFlows.ts'

const HOME = '/Users/me'

function workspace(overrides: Partial<Workspace> & { id: string }): Workspace {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    path: overrides.path ?? `~/${overrides.id}`,
    parentID: overrides.parentID ?? null,
    group: overrides.group ?? null,
    archivedAt: overrides.archivedAt ?? null,
    plainWorktree: overrides.plainWorktree ?? false,
    claudeCommand: overrides.claudeCommand ?? null,
    remoteCommand: overrides.remoteCommand ?? null,
    ghCommand: overrides.ghCommand ?? null,
    browserURL: overrides.browserURL ?? null,
    archiveCommand: overrides.archiveCommand ?? null,
    workStatus: overrides.workStatus ?? null,
    parked: false,
    autoPullOnActivate: overrides.autoPullOnActivate ?? null,
    issuesEnabled: overrides.issuesEnabled ?? null,
    issueSource: overrides.issueSource ?? null,
    fizzyBoardID: overrides.fizzyBoardID ?? null,
    pullRequestsEnabled: overrides.pullRequestsEnabled ?? null,
    pullRequestsFilter: overrides.pullRequestsFilter ?? null,
    commands: overrides.commands ?? null,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/**
 * The store seam under test. `mutate` runs `apply` against its own live list, so a test can drop a
 * concurrent change in through `beforeApply` and see whether the flow's lookup notices.
 */
class FakeStore implements WorktreeStore {
  list: Workspace[]
  readable = true
  /** Forced outcome for the *write*; `apply` still runs, as a real refusal from disk would. */
  writeOutcome: StoreOutcome | null = null
  /** Runs immediately before `apply`, standing in for another window's write. */
  beforeApply: (() => void) | null = null
  applyCount = 0

  constructor(list: Workspace[], private readonly events: string[]) {
    this.list = list
  }

  read(): Promise<readonly Workspace[] | null> {
    return Promise.resolve(this.readable ? this.list : null)
  }

  mutate(apply: (list: readonly Workspace[]) => Workspace[] | null): Promise<StoreOutcome> {
    this.applyCount += 1
    this.beforeApply?.()
    const next = apply(this.list)
    this.events.push('store.write')
    if (this.writeOutcome !== null) return Promise.resolve(this.writeOutcome)
    if (next === null) return Promise.resolve('refused')
    this.list = next
    return Promise.resolve('written')
  }
}

interface GitKnobs {
  addResult?: GitWriteOutcome
  /** A branch whose `addWorktree` throws rather than returning an outcome. */
  throwOnAdd?: string
  holdAdd?: Promise<void>
  pullRequestResult?: GitWriteOutcome
  holdPullRequest?: Promise<void>
  removeResult?: GitWriteOutcome
  renameResult?: GitWriteOutcome
  hasUncommitted?: boolean
  currentBranch?: string | null
  existingBranches?: readonly string[]
  /** Held open to keep an in-flight gate closed while a test fires a second call. */
  holdDirtyCheck?: Promise<void>
  holdRemove?: Promise<void>
  holdRename?: Promise<void>
}

interface Harness {
  flows: WorktreeFlows
  store: FakeStore
  events: string[]
  rec: {
    addWorktree: { branch: string; path: string; repo: string; newBranch: boolean }[]
    addPullRequestWorktree: { number: number; path: string; repo: string; gh: string; remote: string | null }[]
    removeWorktree: { path: string; repo: string; force: boolean }[]
    rename: { from: string; to: string; repo: string }[]
    dirtyChecks: string[]
    bridgeChecks: { name: string; path: string; remote: string }[]
    selected: string[]
    /** Only the selections marked as coming from a pull request — the ones that open the PR view. */
    selectedOnPullRequest: string[]
    evictedSessions: string[]
    evictedState: string[]
    deletedLogs: string[]
    seededInput: { id: string; contents: string; submit: boolean }[]
    ensured: { id: string; sessionID: string }[]
    seeded: { id: string; sessionID: string }[]
    removedSpaces: string[]
    confirms: string[]
    branchRenamed: number
    createdDirectories: string[]
    archiveCommands: { id: string; command: string }[]
  }
}

interface HarnessOptions {
  git?: GitKnobs
  /** Paths holding a `.git`, expanded. */
  gitPaths?: readonly string[]
  /** Expanded path to its resolved (symlink-free) spelling; identity when absent. */
  resolved?: Record<string, string>
  existingDirectories?: readonly string[]
  createDirectoryError?: string
  /** Held open so a test can inspect the gates while a plain creation is in flight. */
  holdCreateDirectory?: Promise<void>
  bridgeRefusal?: string | null
  confirm?: boolean
  /** Held open so a test can fire a second call while the confirmation is still pending. */
  holdConfirm?: Promise<void>
  mostRecentSession?: string | null
  worktreesFolder?: string | null
  /** Held open to stand for a `realpath` hung on a dead mount. */
  holdDeleteLog?: Promise<void>
  archiveCommandFailure?: string
  holdArchiveCommand?: Promise<void>
}

function harness(list: Workspace[], options: HarnessOptions = {}): Harness {
  const events: string[] = []
  const store = new FakeStore(list, events)
  const git = options.git ?? {}
  let ids = 0
  const rec: Harness['rec'] = {
    addWorktree: [],
    addPullRequestWorktree: [],
    removeWorktree: [],
    rename: [],
    dirtyChecks: [],
    bridgeChecks: [],
    selected: [],
    selectedOnPullRequest: [],
    evictedSessions: [],
    evictedState: [],
    deletedLogs: [],
    seededInput: [],
    ensured: [],
    seeded: [],
    removedSpaces: [],
    confirms: [],
    branchRenamed: 0,
    createdDirectories: [],
    archiveCommands: [],
  }

  const deps: WorktreeFlowDeps = {
    store,
    home: HOME,
    newID: () => `id-${(ids += 1)}`,
    git: {
      async addWorktree(branch, path, repo, newBranch) {
        rec.addWorktree.push({ branch, path, repo, newBranch })
        events.push('git.addWorktree')
        if (branch === git.throwOnAdd) throw new Error('git crashed')
        await git.holdAdd
        return git.addResult ?? { ok: true }
      },
      async addPullRequestWorktree(number, path, repo, gh, remote) {
        rec.addPullRequestWorktree.push({ number, path, repo, gh, remote })
        await git.holdPullRequest
        return git.pullRequestResult ?? { ok: true }
      },
      async removeWorktree(path, repo, force) {
        rec.removeWorktree.push({ path, repo, force })
        await git.holdRemove
        return git.removeResult ?? { ok: true }
      },
      async hasUncommittedChanges(path) {
        rec.dirtyChecks.push(path)
        await git.holdDirtyCheck
        return git.hasUncommitted ?? false
      },
      async existingBranchNames() {
        return new Set(git.existingBranches ?? [])
      },
      async renameBranch(from, to, repo) {
        rec.rename.push({ from, to, repo })
        await git.holdRename
        return git.renameResult ?? { ok: true }
      },
      async currentBranch() {
        return git.currentBranch === undefined ? 'main' : git.currentBranch
      },
    },
    async hasDotGit(path) {
      return (options.gitPaths ?? []).includes(path)
    },
    async createDirectory(path) {
      rec.createdDirectories.push(path)
      await options.holdCreateDirectory
      return options.createDirectoryError ?? null
    },
    async directoryExists(path) {
      return (options.existingDirectories ?? []).includes(path)
    },
    resolvePath: (path) => options.resolved?.[path] ?? path,
    worktreesFolder: async () => options.worktreesFolder ?? null,
    async remoteBridgeRefusal(name, path, remote) {
      rec.bridgeChecks.push({ name, path, remote })
      return options.bridgeRefusal ?? null
    },
    async runArchiveCommand(worktree, command) {
      rec.archiveCommands.push({ id: worktree.id, command })
      events.push('runArchiveCommand')
      await options.holdArchiveCommand
      return options.archiveCommandFailure ?? null
    },
    evictSession: (id) => {
      rec.evictedSessions.push(id)
      events.push('evictSession')
    },
    async deleteActivityLog(path) {
      rec.deletedLogs.push(path)
      await options.holdDeleteLog
    },
    evictPersistedState: (id) => {
      rec.evictedState.push(id)
      events.push('evictPersistedState')
    },
    seedClaudeInput: (target, contents, submit) => rec.seededInput.push({ id: target.id, contents, submit }),
    async confirmPermanentDelete(id) {
      rec.confirms.push(id)
      events.push('confirm')
      await options.holdConfirm
      return options.confirm ?? true
    },
    ensureSpace: (id, sessionID) => {
      rec.ensured.push({ id, sessionID })
      events.push('ensureSpace')
    },
    seedSpace: (id, sessionID) => {
      rec.seeded.push({ id, sessionID })
      events.push('seedSpace')
    },
    removeSpace: (id) => {
      rec.removedSpaces.push(id)
      events.push('removeSpace')
    },
    mostRecentClaudeSessionID: () => options.mostRecentSession ?? null,
    onSelect: (id, opensPullRequest) => {
      rec.selected.push(id)
      if (opensPullRequest === true) rec.selectedOnPullRequest.push(id)
    },
    onBranchRenamed: () => {
      rec.branchRenamed += 1
    },
  }

  const flows = new WorktreeFlows(deps)
  return { flows, store, events, rec }
}

const blank = (name: string): NewWorktreeSource => ({ kind: 'blank', name })

// MARK: - Containment

describe('subpath', () => {
  const parent = '/Users/me/acme'

  it('reads an empty or blank field as the parent folder itself', () => {
    expect(subpath('', parent, HOME)).toBe('')
    expect(subpath('   ', parent, HOME)).toBe('')
    expect(subpath('/Users/me/acme', parent, HOME)).toBe('')
    expect(subpath('/Users/me/acme/', parent, HOME)).toBe('')
  })

  it('answers with a path relative to the parent', () => {
    expect(subpath('projects/dash', parent, HOME)).toBe('projects/dash')
    expect(subpath('projects/dash/', parent, HOME)).toBe('projects/dash')
    expect(subpath('./projects//dash', parent, HOME)).toBe('projects/dash')
    expect(subpath('/Users/me/acme/projects/dash', parent, HOME)).toBe('projects/dash')
    expect(subpath('~/acme/projects/dash', parent, HOME)).toBe('projects/dash')
  })

  it('keeps a path that looks like an escape but normalizes back inside', () => {
    expect(subpath('sub/../other', parent, HOME)).toBe('other')
    expect(subpath('projects/../lib', parent, HOME)).toBe('lib')
    expect(subpath('/Users/me/acme/x/../y', parent, HOME)).toBe('y')
  })

  it('refuses every way out of the parent', () => {
    expect(subpath('../sibling', parent, HOME)).toBeNull()
    expect(subpath('projects/../../sibling', parent, HOME)).toBeNull()
    expect(subpath('/Users/me/other', parent, HOME)).toBeNull()
    expect(subpath('~/elsewhere', parent, HOME)).toBeNull()
    expect(subpath('/', parent, HOME)).toBeNull()
    // A sibling whose name merely starts with the parent's isn't inside it.
    expect(subpath('/Users/me/acme-old/x', parent, HOME)).toBeNull()
  })

  it('refuses a bare or rooted ~ with no home to resolve it against, rather than reading it as the parent', () => {
    expect(subpath('~', parent, '')).toBeNull()
    expect(subpath('~/foo', parent, '')).toBeNull()
    // A real home still refuses — the empty-home case above is the only thing the guard changes.
    expect(subpath('~', parent, '/Users/someone')).toBeNull()
    // A non-~ case is unaffected by an empty home.
    expect(subpath('projects/dash', parent, '')).toBe('projects/dash')
  })
})

// `subpath`'s containment tail and `shared/filePath.ts`'s `relativeTo` are two independent
// implementations of the same rule; this pins them to agreeing on it, on absolute candidates, up to
// the one deliberate difference: an equal path answers `''` here (the New Worktree sheet's Folder
// row for "the parent's own folder") where `relativeTo` answers `null`.
describe('subpath agrees with relativeTo on containment', () => {
  const parent = '/Users/me/acme'
  const normalize = (path: string): string => '/' + standardize(path).join('/')

  const candidates = [
    '',
    '/',
    parent,
    `${parent}/`,
    `${parent}/projects/dash`,
    `${parent}/projects//dash`,
    `${parent}/./projects/dash`,
    `${parent}/x/../y`,
    `${parent}/..`,
    `${parent}/../..`,
    '/..',
    '/../..',
    '/Users/me/other',
  ]

  for (const candidate of candidates) {
    it(`agrees for ${JSON.stringify(candidate)}`, () => {
      const actual = subpath(candidate, parent, HOME)
      const isParentItself = candidate.trim() === '' || normalize(candidate) === normalize(parent)
      const expected = isParentItself ? '' : relativeTo(candidate, parent)
      expect(actual).toBe(expected)
    })
  }
})

describe('worktreeContainer', () => {
  it('is the repo folder with a -worktrees suffix, beside the repo', () => {
    expect(worktreeContainer('/Users/me/code/steward')).toBe('/Users/me/code/steward-worktrees')
    expect(worktreeContainer('/Users/me/code/steward/')).toBe('/Users/me/code/steward-worktrees')
  })

  it('is a repo-named folder under the worktrees folder when one is set', () => {
    expect(worktreeContainer('/Users/me/code/steward', '/Users/Shared/wt/')).toBe('/Users/Shared/wt/steward')
  })

  it('stays beside the repo when the worktrees folder is the one holding the repo', () => {
    expect(worktreeContainer('/Users/me/code/steward', '/Users/me/code/')).toBe('/Users/me/code/steward-worktrees')
    expect(worktreeContainer('/Users/me/code/steward', '/Users/me/Code')).toBe('/Users/me/code/steward-worktrees')
  })
})

// MARK: - The in-flight gates

describe('the creation queue', () => {
  it('runs two creations for one parent in order and lets another parent through', async () => {
    const one = workspace({ id: 'repo' })
    const two = workspace({ id: 'other' })
    const { flows, rec } = harness([one, two], { gitPaths: ['/Users/me/repo', '/Users/me/other'] })

    await Promise.all([
      flows.createBlankWorktree('alpha', one),
      flows.createBlankWorktree('beta', one),
      flows.createBlankWorktree('gamma', two),
    ])

    expect(rec.addWorktree.map((call) => call.branch)).toEqual(['alpha', 'gamma', 'beta'])
    expect(flows.creatingParentIDs.size).toBe(0)
  })

  it('starts the second creation only after the first finishes, and spins until both are done', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, rec } = harness([repo], { git: { holdPullRequest: hold.promise } })

    const first = flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo, true)
    const second = flows.openPullRequestInWorktree({ number: 13, worktreeName: 'pr-13' }, repo, true)
    await until(() => rec.addPullRequestWorktree.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rec.addPullRequestWorktree.map((call) => call.number)).toEqual([12])

    hold.resolve()
    await first
    expect(flows.creatingParentIDs.has('repo')).toBe(true)
    await second

    expect(rec.addPullRequestWorktree.map((call) => call.number)).toEqual([12, 13])
    expect(flows.creatingParentIDs.size).toBe(0)
  })

  it('opens a queued duplicate on the worktree the first creation made', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], { git: { holdPullRequest: hold.promise } })

    const first = flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)
    const second = flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.addPullRequestWorktree.map((call) => call.number)).toEqual([12])
    expect(store.list).toHaveLength(2)
    const child = store.list.find((w) => w.name === 'pr-12')
    expect(rec.selected).toEqual([child?.id, child?.id])
    expect(flows.errors).toEqual([])
  })

  it('opens a queued duplicate issue on the worktree the first creation made', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], { git: { holdAdd: hold.promise } })

    const issue = { worktreeName: 'issue-7' }
    const first = flows.openIssueInWorktree(issue, repo)
    const second = flows.openIssueInWorktree(issue, repo)
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.addWorktree.map((call) => call.branch)).toEqual(['issue-7'])
    const child = store.list.find((w) => w.name === 'issue-7')
    expect(rec.selected).toEqual([child?.id, child?.id])
    expect(flows.errors).toEqual([])
  })

  it('tells onCreated about a queued duplicate issue only once, for the worktree it made', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, store } = harness([repo], { git: { holdAdd: hold.promise } })
    const created: string[] = []
    const issue: NewWorktreeSource = { kind: 'issue', issue: { worktreeName: 'issue-7' } }

    const first = flows.createWorktree(issue, '', repo, true, (child) => created.push(child.id))
    const second = flows.createWorktree(issue, '', repo, true, (child) => created.push(child.id))
    hold.resolve()
    await Promise.all([first, second])

    expect(created).toEqual([store.list.find((w) => w.name === 'issue-7')?.id])
  })

  it('pushes the spinner on when the queue starts and off only when it is empty', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, rec } = harness([repo], { git: { holdPullRequest: hold.promise } })
    const pushed: string[][] = []
    flows.onChange(() => pushed.push([...flows.creatingParentIDs]))

    const first = flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo, true)
    const second = flows.openPullRequestInWorktree({ number: 13, worktreeName: 'pr-13' }, repo, true)
    await until(() => rec.addPullRequestWorktree.length === 1)
    hold.resolve()
    await Promise.all([first, second])

    expect(pushed[0]).toEqual(['repo'])
    expect(pushed.at(-1)).toEqual([])
    expect(pushed.slice(0, -1).every((ids) => ids.length === 1)).toBe(true)
  })

  it('skips a queued creation whose parent was removed while it waited', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], { git: { holdPullRequest: hold.promise } })

    const first = flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)
    const second = flows.openPullRequestInWorktree({ number: 13, worktreeName: 'pr-13' }, repo)
    await until(() => rec.addPullRequestWorktree.length === 1)
    store.list = []
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.addPullRequestWorktree.map((call) => call.number)).toEqual([12])
  })

  it('picks a generated name only once the creation ahead of it is done', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, rec } = harness([repo], { gitPaths: ['/Users/me/repo'], git: { holdAdd: hold.promise } })
    const pickedAfter: number[] = []

    const first = flows.createBlankWorktree('alpha', repo)
    const second = flows.createBlankWorktree(async () => {
      pickedAfter.push(rec.addWorktree.length)
      return 'beta'
    }, repo)
    await until(() => rec.addWorktree.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(pickedAfter).toEqual([])
    hold.resolve()
    await Promise.all([first, second])

    expect(pickedAfter).toEqual([1])
    expect(rec.addWorktree.map((call) => call.branch)).toEqual(['alpha', 'beta'])
  })

  it('runs a queued checkout with the settings its parent has when it starts, not when it was queued', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], { git: { holdPullRequest: hold.promise } })

    const first = flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)
    const second = flows.openPullRequestInWorktree({ number: 13, worktreeName: 'pr-13' }, repo)
    await until(() => rec.addPullRequestWorktree.length === 1)
    store.list = store.list.map((w) => (w.id === 'repo' ? { ...w, remoteCommand: 'orb -m vm' } : w))
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.addPullRequestWorktree.map((call) => [call.number, call.remote])).toEqual([
      [12, null],
      [13, 'orb -m vm'],
    ])
    expect(rec.bridgeChecks.map((check) => check.remote)).toEqual(['orb -m vm'])
  })

  it('keeps the remote command it probed when the parent gains one during the checkout', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], { git: { holdPullRequest: hold.promise } })

    const run = flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)
    await until(() => rec.addPullRequestWorktree.length === 1)
    store.list = store.list.map((w) => (w.id === 'repo' ? { ...w, remoteCommand: 'orb -m vm' } : w))
    hold.resolve()
    await run

    expect(store.list.find((w) => w.name === 'pr-12')?.remoteCommand).toBeNull()
    expect(rec.bridgeChecks).toEqual([])
  })

  it('runs a queued creation after the one before it throws, and still reports the throw to its caller', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, rec } = harness([repo], { gitPaths: ['/Users/me/repo'], git: { throwOnAdd: 'alpha' } })

    const failing = flows.createBlankWorktree('alpha', repo)
    const queued = flows.createBlankWorktree('beta', repo)

    await expect(failing).rejects.toThrow('git crashed')
    await queued
    expect(rec.addWorktree.map((call) => call.branch)).toEqual(['alpha', 'beta'])
    expect(flows.creatingParentIDs.size).toBe(0)
  })

  it('releases once the creation finishes', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, rec } = harness([repo], { gitPaths: ['/Users/me/repo'] })

    await flows.createBlankWorktree('alpha', repo)
    await flows.createBlankWorktree('beta', repo)

    expect(rec.addWorktree.map((call) => call.branch)).toEqual(['alpha', 'beta'])
  })
})

describe('the rename gate', () => {
  it('collapses two renames of one worktree and lets two worktrees through', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const one = workspace({ id: 'wt1', parentID: 'repo' })
    const two = workspace({ id: 'wt2', parentID: 'repo' })
    const { flows, rec } = harness([repo, one, two], { git: { holdRename: hold.promise } })

    const runs = [
      flows.renameBranch(one, 'a'),
      flows.renameBranch(one, 'b'),
      flows.renameBranch(two, 'c'),
    ]
    hold.resolve()
    await Promise.all(runs)

    expect(rec.rename.map((call) => call.to)).toEqual(['a', 'c'])
    expect(flows.renamingIDs.size).toBe(0)
  })
})

describe('the archive gate', () => {
  it('spins while the dirty check runs, so a second click is swallowed', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const child = workspace({ id: 'wt', parentID: 'repo' })
    const { flows, rec } = harness([repo, child], { git: { holdDirtyCheck: hold.promise } })

    const first = flows.archiveWorktree(child)
    expect(flows.archivingIDs.has('wt')).toBe(true)
    const second = flows.archiveWorktree(child)
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.dirtyChecks).toEqual(['/Users/me/wt'])
    expect(flows.archivingIDs.size).toBe(0)
  })
})

describe('the removal gate', () => {
  it('swallows a second delete of the same worktree and lets another through', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const one = workspace({ id: 'wt1', parentID: 'repo', archivedAt: 1 })
    const two = workspace({ id: 'wt2', parentID: 'repo', archivedAt: 1 })
    const { flows, rec } = harness([repo, one, two], {
      git: { holdRemove: hold.promise },
      existingDirectories: ['/Users/me/wt1', '/Users/me/wt2'],
    })

    const runs = [
      flows.permanentlyDeleteWorktree(one, false),
      flows.permanentlyDeleteWorktree(one, false),
      flows.permanentlyDeleteWorktree(two, false),
    ]
    hold.resolve()
    await Promise.all(runs)

    expect(rec.removeWorktree.map((call) => call.path)).toEqual(['/Users/me/wt1', '/Users/me/wt2'])
  })

  it('takes the gate before the confirmation, so a second click cannot open a second prompt', async () => {
    const hold = deferred<void>()
    const repo = workspace({ id: 'repo' })
    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const { flows, rec } = harness([repo, child], {
      holdConfirm: hold.promise,
      existingDirectories: ['/Users/me/wt'],
    })

    const first = flows.permanentlyDeleteWorktree(child, false)
    const second = flows.permanentlyDeleteWorktree(child, false)
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.confirms).toEqual(['wt'])
    expect(rec.removeWorktree).toHaveLength(1)
  })
})

describe('the error list', () => {
  it('keeps both of two failures that land close together', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows } = harness([repo], {
      gitPaths: ['/Users/me/repo'],
      git: { addResult: { ok: false, message: 'branch exists' } },
    })

    await flows.createBlankWorktree('alpha', repo)
    await flows.createBlankWorktree('beta', repo)

    expect(flows.errors).toEqual(['branch exists', 'branch exists'])
    flows.dismissError()
    expect(flows.errors).toEqual(['branch exists'])
  })

  it('caps at a bound, dropping the oldest so a run of failures cannot grow it forever', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows } = harness([repo], {
      gitPaths: ['/Users/me/repo'],
      git: { addResult: { ok: false, message: 'branch exists' } },
    })

    for (let i = 0; i < 25; i += 1) {
      await flows.createBlankWorktree(`alpha${i}`, repo)
    }

    expect(flows.errors.length).toBeLessThanOrEqual(20)
  })
})

// MARK: - Creation

describe('blank creation', () => {
  it('adds the nested worktree at the container path and selects it', async () => {
    const repo = workspace({ id: 'repo', path: '~/code/steward' })
    const { flows, store, rec } = harness([repo], { gitPaths: ['/Users/me/code/steward'] })

    await flows.createBlankWorktree('alpha', repo)

    expect(rec.addWorktree).toEqual([
      {
        branch: 'alpha',
        path: '/Users/me/code/steward-worktrees/alpha',
        repo: '/Users/me/code/steward',
        newBranch: true,
      },
    ])
    const child = store.list[1] as Workspace
    expect(child.name).toBe('alpha')
    expect(child.path).toBe('~/code/steward-worktrees/alpha')
    expect(child.parentID).toBe('repo')
    expect(child.plainWorktree).toBe(false)
    expect(rec.selected).toEqual([child.id])
    expect(flows.errors).toEqual([])
  })

  it('adds it under the worktrees folder when one is set', async () => {
    const repo = workspace({ id: 'repo', path: '~/code/steward' })
    const { flows, store, rec } = harness([repo], {
      gitPaths: ['/Users/me/code/steward'],
      worktreesFolder: '/Users/Shared/wt',
    })

    await flows.createBlankWorktree('alpha', repo)

    expect(rec.addWorktree.map((call) => call.path)).toEqual(['/Users/Shared/wt/steward/alpha'])
    expect((store.list[1] as Workspace).path).toBe('/Users/Shared/wt/steward/alpha')
  })

  it('surfaces a git failure and adds nothing', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], {
      gitPaths: ['/Users/me/repo'],
      git: { addResult: { ok: false, message: 'branch exists' } },
    })

    await flows.createBlankWorktree('alpha', repo)

    expect(flows.errors).toEqual(['branch exists'])
    expect(store.list).toHaveLength(1)
    expect(rec.selected).toEqual([])
  })

  it('hands back the worktree it orphaned when the list refuses the row', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, store } = harness([repo], { gitPaths: ['/Users/me/repo'] })
    store.writeOutcome = 'refused'

    await flows.createBlankWorktree('alpha', repo)

    expect(flows.errors[0]).toContain('/Users/me/repo-worktrees/alpha')
    expect(flows.errors[0]).toContain('git worktree remove /Users/me/repo-worktrees/alpha')
  })

  it('seeds the prompt into the new worktree pane', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], { gitPaths: ['/Users/me/repo'] })

    await flows.openPromptInWorktree('alpha', 'do the thing', repo)

    const child = store.list[1] as Workspace
    expect(rec.seededInput).toEqual([{ id: child.id, contents: 'do the thing', submit: true }])
  })

  it('does not seed a prompt the creation never delivered', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, rec } = harness([repo], {
      gitPaths: ['/Users/me/repo'],
      git: { addResult: { ok: false, message: 'nope' } },
    })

    await flows.openPromptInWorktree('alpha', 'do the thing', repo)

    expect(rec.seededInput).toEqual([])
  })
})

describe('the remote bridge check', () => {
  const remote = workspace({
    id: 'remote',
    path: '/Users/x/OrbStack/dev-vm/srv/app',
    remoteCommand: 'orb -m dev-vm',
  })

  it('runs once per creation, before the body, for a remote parent', async () => {
    const { flows, rec } = harness([remote], { gitPaths: ['/Users/x/OrbStack/dev-vm/srv/app'] })

    await flows.createBlankWorktree('alpha', remote)

    expect(rec.bridgeChecks).toEqual([
      { name: 'remote', path: '/Users/x/OrbStack/dev-vm/srv/app', remote: 'orb -m dev-vm' },
    ])
    expect(rec.addWorktree).toHaveLength(1)
  })

  it('keeps a remote parent beside its repo, ignoring the worktrees folder', async () => {
    const { flows, rec } = harness([remote], {
      gitPaths: ['/Users/x/OrbStack/dev-vm/srv/app'],
      worktreesFolder: '/Users/Shared/wt',
    })

    await flows.createBlankWorktree('alpha', remote)

    expect(rec.addWorktree.map((call) => call.path)).toEqual(['/Users/x/OrbStack/dev-vm/srv/app-worktrees/alpha'])
  })

  it('refuses the creation and reports, running no git at all', async () => {
    const { flows, store, rec } = harness([remote], {
      gitPaths: ['/Users/x/OrbStack/dev-vm/srv/app'],
      bridgeRefusal: 'sudo ln -sfn / …',
    })

    await flows.createBlankWorktree('alpha', remote)

    expect(rec.addWorktree).toEqual([])
    expect(store.list).toHaveLength(1)
    expect(flows.errors).toEqual(['sudo ln -sfn / …'])
  })

  it('covers adoption too, which creates nothing but is just as dead in a VM', async () => {
    const { flows, store } = harness([remote], {
      gitPaths: ['/Users/x/OrbStack/dev-vm/srv/app', '/Users/x/OrbStack/dev-vm/srv/app-worktrees/a'],
      bridgeRefusal: 'sudo ln -sfn / …',
    })

    await flows.openExistingWorktree(
      { path: '/Users/x/OrbStack/dev-vm/srv/app-worktrees/a', branch: 'a' },
      remote,
    )

    expect(store.list).toHaveLength(1)
    expect(flows.errors).toEqual(['sudo ln -sfn / …'])
  })

  it('never runs for a local parent', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, rec } = harness([repo], { gitPaths: ['/Users/me/repo'] })

    await flows.createBlankWorktree('alpha', repo)

    expect(rec.bridgeChecks).toEqual([])
  })
})

// MARK: - The dispatch

describe('createWorktree', () => {
  it('routes a repo down the git path', async () => {
    const repo = workspace({ id: 'repo' })
    const { flows, store, rec } = harness([repo], { gitPaths: ['/Users/me/repo'] })

    await flows.createWorktree(blank('alpha'), '', repo)

    expect(rec.addWorktree.map((call) => call.branch)).toEqual(['alpha'])
    expect((store.list[1] as Workspace).plainWorktree).toBe(false)
  })

  it('routes a non-git workspace to a named plain worktree, with no git anywhere near it', async () => {
    const notes = workspace({ id: 'notes' })
    const { flows, store, rec } = harness([notes])

    await flows.createWorktree(blank('drafting'), '', notes)

    const child = store.list[1] as Workspace
    expect(child.name).toBe('drafting')
    expect(child.plainWorktree).toBe(true)
    expect(child.path).toBe(notes.path)
    expect(rec.addWorktree).toEqual([])
    expect(rec.selected).toEqual([child.id])
  })

  it('takes the live stat, not a stale detector: a folder that became a repo branches', async () => {
    const notes = workspace({ id: 'notes' })
    const { flows, store, rec } = harness([notes], { gitPaths: ['/Users/me/notes'] })

    await flows.createWorktree(blank('drafting'), '', notes)

    expect(rec.addWorktree).toHaveLength(1)
    expect((store.list[1] as Workspace).plainWorktree).toBe(false)
  })

  it('names a plain worktree after an issue and reuses it on a second pick', async () => {
    const notes = workspace({ id: 'notes' })
    const source: NewWorktreeSource = { kind: 'issue', issue: { worktreeName: 'issue-gh-7' } }
    const { flows, store, rec } = harness([notes])

    await flows.createWorktree(source, '', notes)
    const child = store.list[1] as Workspace
    expect(child.name).toBe('issue-gh-7')

    await flows.createWorktree(source, '', notes)

    expect(store.list).toHaveLength(2)
    expect(rec.selected).toEqual([child.id, child.id])
  })

  it('tells onCreated about a new plain issue worktree, and not about a reused one', async () => {
    const notes = workspace({ id: 'notes' })
    const source: NewWorktreeSource = { kind: 'issue', issue: { worktreeName: 'card-fz-7' } }
    const { flows, store } = harness([notes])
    const created: string[] = []

    await flows.createWorktree(source, '', notes, true, (child) => created.push(child.id))
    await flows.createWorktree(source, '', notes, true, (child) => created.push(child.id))

    expect(created).toEqual([store.list[1]?.id])
  })

  it('submits the prompt to a new plain worktree', async () => {
    const notes = workspace({ id: 'notes' })
    const { flows, store, rec } = harness([notes])

    await flows.createWorktree({ kind: 'prompt', name: 'outline', contents: 'Draft it' }, '', notes)

    expect(rec.seededInput).toEqual([{ id: store.list[1]?.id, contents: 'Draft it', submit: true }])
  })

  it('pastes the prompt into a reused plain worktree, unsubmitted, rather than dropping what was typed', async () => {
    const notes = workspace({ id: 'notes' })
    const { flows, store, rec } = harness([notes])

    await flows.createWorktree(blank('outline'), '', notes)
    const child = store.list[1] as Workspace
    await flows.createWorktree({ kind: 'prompt', name: 'outline', contents: 'Draft it' }, '', notes)

    expect(store.list).toHaveLength(2)
    expect(rec.seededInput).toEqual([{ id: child.id, contents: 'Draft it', submit: false }])
  })

  it('reports rather than dropping a PR or Existing source aimed at a non-git workspace', async () => {
    const notes = workspace({ id: 'notes' })
    const { flows, store } = harness([notes])

    await flows.createWorktree(
      { kind: 'pullRequest', pullRequest: { number: 3, worktreeName: 'pr-3' } },
      '',
      notes,
    )
    await flows.createWorktree({ kind: 'existing', worktree: { path: '/x', branch: null } }, '', notes)

    expect(store.list).toHaveLength(1)
    expect(flows.errors).toEqual([
      noRepositoryMessage('notes', '/Users/me/notes'),
      noRepositoryMessage('notes', '/Users/me/notes'),
    ])
  })
})

// MARK: - Adoption (the Existing tab)

describe('openExistingWorktree', () => {
  const repo = workspace({ id: 'repo' })
  const directory = '/Users/me/repo-worktrees/alpha'

  it('adopts the directory git named and selects it, creating nothing', async () => {
    const { flows, store, rec } = harness([repo], { gitPaths: [directory] })

    await flows.openExistingWorktree({ path: directory, branch: 'alpha' }, repo)

    const child = store.list[1] as Workspace
    expect(child.name).toBe('alpha')
    expect(child.path).toBe('~/repo-worktrees/alpha')
    expect(child.parentID).toBe('repo')
    expect(rec.addWorktree).toEqual([])
    expect(rec.selected).toEqual([child.id])
    expect(flows.errors).toEqual([])
  })

  it('selects and unarchives the row already on that directory, spelled through a symlink', async () => {
    const child = workspace({
      id: 'wt',
      name: 'alpha',
      path: '~/repo-links/alpha',
      parentID: 'repo',
      archivedAt: 1,
    })
    const { flows, store, rec } = harness([repo, child], {
      gitPaths: [directory],
      resolved: { '/Users/me/repo-links/alpha': directory },
    })

    await flows.openExistingWorktree({ path: directory, branch: 'alpha' }, repo)

    expect(store.list).toHaveLength(2)
    expect((store.list[1] as Workspace).archivedAt).toBeNull()
    expect(rec.selected).toEqual(['wt'])
  })

  it('refuses a directory another workspace already holds', async () => {
    const other = workspace({ id: 'other' })
    const held = workspace({ id: 'wt', name: 'alpha', path: '~/repo-worktrees/alpha', parentID: 'other' })
    const { flows, store, rec } = harness([repo, other, held], { gitPaths: [directory] })

    await flows.openExistingWorktree({ path: directory, branch: 'alpha' }, repo)

    expect(store.list).toHaveLength(3)
    expect(rec.selected).toEqual([])
    expect(flows.errors[0]).toContain('already open')
  })

  it('names the archive when the row holding it is archived elsewhere', async () => {
    const other = workspace({ id: 'other' })
    const held = workspace({
      id: 'wt',
      name: 'alpha',
      path: '~/repo-worktrees/alpha',
      parentID: 'other',
      archivedAt: 1,
    })
    const { flows, store } = harness([repo, other, held], { gitPaths: [directory] })

    await flows.openExistingWorktree({ path: directory, branch: 'alpha' }, repo)

    expect(store.list).toHaveLength(3)
    expect(flows.errors[0]).toContain('in the archive')
  })

  it('refuses a folder that is no longer a worktree, not merely a missing one', async () => {
    const { flows, store } = harness([repo], { gitPaths: [] })

    await flows.openExistingWorktree({ path: directory, branch: 'alpha' }, repo)

    expect(store.list).toHaveLength(1)
    expect(flows.errors[0]).toContain(`There's no worktree at ${directory}`)
  })

  it('reports nothing for a quiet adoption of a folder that is gone', async () => {
    const { flows, store } = harness([repo], { gitPaths: [] })

    expect(await flows.openExistingWorktree({ path: directory, branch: null }, repo, true, true)).toBe(false)

    expect(store.list).toHaveLength(1)
    expect(flows.errors).toEqual([])
  })

  it('resolves true only for the call that added the row', async () => {
    const { flows, store } = harness([repo], { gitPaths: [directory] })

    expect(await flows.openExistingWorktree({ path: directory, branch: null }, repo, true, true)).toBe(true)
    expect(await flows.openExistingWorktree({ path: directory, branch: null }, repo, true, true)).toBe(false)
    expect(store.list).toHaveLength(2)
  })

  it('reports when the list refuses the row, without the remove line it never created', async () => {
    const { flows, store } = harness([repo], { gitPaths: [directory] })
    store.writeOutcome = 'refused'

    await flows.openExistingWorktree({ path: directory, branch: 'alpha' }, repo)

    expect(flows.errors[0]).toContain("Couldn't add the worktree at")
    expect(flows.errors[0]).not.toContain('git worktree remove')
  })

  it('sees a row another window added after the list was read — nothing awaits in that gap', async () => {
    const { flows, store, rec } = harness([repo], { gitPaths: [directory] })
    // The second window's write lands between this flow's read and its own write. A lookup made
    // against the list read earlier would miss it and put a second row on one directory.
    store.beforeApply = () => {
      store.beforeApply = null
      store.list = [
        ...store.list,
        workspace({ id: 'other-window', name: 'alpha', path: '~/repo-worktrees/alpha', parentID: 'repo' }),
      ]
    }

    await flows.openExistingWorktree({ path: directory, branch: 'alpha' }, repo)

    expect(store.list.filter((entry) => entry.parentID === 'repo')).toHaveLength(1)
    expect(rec.selected).toEqual(['other-window'])
    expect(flows.errors).toEqual([])
  })
})

// MARK: - Plain worktrees

describe('addPlainWorktree ordering', () => {
  const notes = workspace({ id: 'notes' })

  it('registers the parent space before the name-reuse branch can return', async () => {
    // The fixture that catches the reordering: the parent already has a child by this name *and* a
    // conversation of its own, so a reuse return placed ahead of step 1 leaves it unpinned forever.
    const declared = workspace({ id: 'declared', name: 'drafting', parentID: 'notes', plainWorktree: true })
    const { flows, store, rec } = harness([notes, declared], { mostRecentSession: 'session-of-the-parent' })

    await flows.createWorktree(blank('drafting'), '', notes)

    expect(rec.ensured).toEqual([{ id: 'notes', sessionID: 'session-of-the-parent' }])
    expect(store.list).toHaveLength(2)
    expect(rec.selected).toEqual(['declared'])
  })

  it('falls back to a fresh id when the parent has never run claude there', async () => {
    const { flows, rec } = harness([notes])

    await flows.createWorktree(blank('drafting'), '', notes)

    expect(rec.ensured).toHaveLength(1)
    expect(rec.ensured[0]?.sessionID).not.toBe('')
  })

  it('skips the parent space for a child rooted at a sub-folder, which has its own cwd', async () => {
    const { flows, store, rec } = harness([notes])

    await flows.createWorktree(blank('dashboard'), 'projects/dashboard', notes)

    const child = store.list[1] as Workspace
    expect(child.path).toBe('~/notes/projects/dashboard')
    expect(rec.createdDirectories).toEqual(['/Users/me/notes/projects/dashboard'])
    expect(rec.ensured).toEqual([])
    expect(rec.seeded.map((call) => call.id)).toEqual([child.id])
  })

  it('seeds the child space before the add, not after', async () => {
    const { flows, events } = harness([notes])

    await flows.createWorktree(blank('drafting'), '', notes)

    expect(events).toEqual(['ensureSpace', 'seedSpace', 'store.write'])
  })

  it('removes the sidecar when the add loses the race', async () => {
    const { flows, store, rec } = harness([notes])
    store.writeOutcome = 'refused'

    await flows.createWorktree(blank('drafting'), '', notes)

    expect(rec.seeded).toHaveLength(1)
    expect(rec.removedSpaces).toEqual([rec.seeded[0]?.id])
    expect(rec.selected).toEqual([])
  })

  it('never seeds a sidecar for a child it reused', async () => {
    const declared = workspace({ id: 'declared', name: 'drafting', parentID: 'notes', plainWorktree: true })
    const { flows, rec } = harness([notes, declared])

    await flows.createWorktree(blank('drafting'), '', notes)

    expect(rec.seeded).toEqual([])
    expect(rec.removedSpaces).toEqual([])
  })

  it('counts archived children in the reuse, and brings the archived one back', async () => {
    const archived = workspace({
      id: 'archived',
      name: 'drafting',
      parentID: 'notes',
      plainWorktree: true,
      archivedAt: 1,
    })
    const { flows, store, rec } = harness([notes, archived])

    await flows.createWorktree(blank('drafting'), '', notes)

    expect(store.list).toHaveLength(2)
    expect((store.list[1] as Workspace).archivedAt).toBeNull()
    expect(rec.selected).toEqual(['archived'])
  })

  it('never joins the creation queue: there is no git to wait for, so no spinner', async () => {
    const hold = deferred<void>()
    const { flows, rec } = harness([notes], { holdCreateDirectory: hold.promise })

    const run = flows.createWorktree(blank('drafting'), '', notes)
    // Let the flow reach the held folder creation — deep inside the plain path — before looking.
    await new Promise((settle) => setTimeout(settle, 0))
    expect(rec.createdDirectories).toEqual(['/Users/me/notes'])
    expect(flows.creatingParentIDs.size).toBe(0)
    hold.resolve()
    await run

    expect(flows.creatingParentIDs.size).toBe(0)
  })

  it('refuses a folder outside the parent and says so', async () => {
    const { flows, store, rec } = harness([notes])

    await flows.createWorktree(blank('dashboard'), '../elsewhere', notes)

    expect(store.list).toHaveLength(1)
    expect(rec.createdDirectories).toEqual([])
    expect(flows.errors[0]).toContain('outside')
  })

  it('reports a folder it could not create', async () => {
    const { flows, store } = harness([notes], { createDirectoryError: 'EACCES' })

    await flows.createWorktree(blank('dashboard'), 'projects/dashboard', notes)

    expect(store.list).toHaveLength(1)
    expect(flows.errors[0]).toContain('EACCES')
  })

  it('refuses a remote parent out loud, since a silent click reads as a bug', async () => {
    const remote = workspace({ id: 'remote', path: '~/OrbStack/dev-vm/app', remoteCommand: 'orb -m dev-vm' })
    const { flows, store, rec } = harness([remote])

    await flows.quickCreatePlainWorktree(remote)

    expect(store.list).toHaveLength(1)
    expect(rec.selected).toEqual([])
    expect(flows.errors).toEqual([noRepositoryMessage('remote', '/Users/me/OrbStack/dev-vm/app')])
  })

  it('refuses a nested parent silently — there is no second level to nest under', async () => {
    const child = workspace({ id: 'child', parentID: 'notes', plainWorktree: true })
    const { flows, store } = harness([notes, child])

    await flows.quickCreatePlainWorktree(child)

    expect(store.list).toHaveLength(2)
    expect(flows.errors).toEqual([])
  })

  it('quick-creates a name that no child, archived ones included, already holds', async () => {
    const taken = workspace({ id: 'taken', name: 'aurora', parentID: 'notes', archivedAt: 1, plainWorktree: true })
    const { flows, store, rec } = harness([notes, taken])

    await flows.quickCreatePlainWorktree(notes)

    const child = store.list[2] as Workspace
    expect(child.name).not.toBe('aurora')
    expect(child.plainWorktree).toBe(true)
    expect(rec.seeded.map((call) => call.id)).toEqual([child.id])
  })
})

// MARK: - Rename

describe('renameBranch', () => {
  const repo = workspace({ id: 'repo' })
  const child = workspace({ id: 'wt', name: 'alpha', parentID: 'repo' })

  it('reads the branch live from the worktree and renames it in the repo', async () => {
    const { flows, rec } = harness([repo, child], { git: { currentBranch: 'old-branch' } })

    await flows.renameBranch(child, 'new-branch')

    expect(rec.rename).toEqual([{ from: 'old-branch', to: 'new-branch', repo: '/Users/me/repo' }])
    expect(rec.branchRenamed).toBe(1)
    expect(flows.errors).toEqual([])
  })

  it('reports a detached HEAD instead of renaming a branch that is not checked out', async () => {
    const { flows, rec } = harness([repo, child], { git: { currentBranch: null } })

    await flows.renameBranch(child, 'new-branch')

    expect(rec.rename).toEqual([])
    expect(rec.branchRenamed).toBe(0)
    expect(flows.errors[0]).toContain('detached HEAD')
  })

  it('surfaces a git failure and leaves the branch cache alone', async () => {
    const { flows, rec } = harness([repo, child], {
      git: { renameResult: { ok: false, message: 'already exists' } },
    })

    await flows.renameBranch(child, 'new-branch')

    expect(flows.errors).toEqual(['already exists'])
    expect(rec.branchRenamed).toBe(0)
  })

  it('does nothing for a worktree whose parent is not in the list', async () => {
    const orphan = workspace({ id: 'wt', parentID: 'ghost' })
    const { flows, rec } = harness([repo], {})

    await flows.renameBranch(orphan, 'new-branch')

    expect(rec.rename).toEqual([])
    expect(flows.errors).toEqual([])
  })
})

// MARK: - Archive

describe('archiveWorktree', () => {
  const repo = workspace({ id: 'repo' })

  it('archives a clean worktree straight away and evicts its session', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo' })
    const { flows, store, rec } = harness([repo, child], { git: { hasUncommitted: false } })

    await flows.archiveWorktree(child)

    expect((store.list[1] as Workspace).archivedAt).not.toBeNull()
    expect(rec.evictedSessions).toEqual(['wt'])
    expect(rec.deletedLogs).toEqual([`${HOME}/wt`])
    expect(flows.confirmingDirtyArchive).toBeNull()
  })

  it('defers a dirty worktree to a confirmation and archives nothing yet', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo' })
    const { flows, store, rec } = harness([repo, child], { git: { hasUncommitted: true } })

    await flows.archiveWorktree(child)

    expect(flows.confirmingDirtyArchive?.id).toBe('wt')
    expect((store.list[1] as Workspace).archivedAt).toBeNull()
    expect(rec.evictedSessions).toEqual([])
    expect(rec.deletedLogs).toEqual([])
  })

  it('skips the dirty check for a plain worktree, which has no git worktree of its own', async () => {
    const plain = workspace({ id: 'p', parentID: 'repo', plainWorktree: true })
    // `hasUncommitted` would defer to a confirmation *if* the check ran against the shared folder.
    const { flows, store, rec } = harness([repo, plain], { git: { hasUncommitted: true } })

    await flows.archiveWorktree(plain)

    expect(rec.dirtyChecks).toEqual([])
    expect((store.list[1] as Workspace).archivedAt).not.toBeNull()
    expect(flows.confirmingDirtyArchive).toBeNull()
    expect(rec.evictedSessions).toEqual(['p'])
    // Its folder is shared, so the log is too.
    expect(rec.deletedLogs).toEqual([])
  })

  it('keeps the persisted state and the Claude sidecar an archive is not meant to reclaim', async () => {
    const plain = workspace({ id: 'p', parentID: 'repo', plainWorktree: true })
    const { flows, store, rec } = harness([repo, plain])

    await flows.archiveWorktree(plain)

    expect((store.list[1] as Workspace).archivedAt).not.toBeNull()
    expect(rec.evictedState).toEqual([])
    expect(rec.removedSpaces).toEqual([])
  })

  it('does not wait for the log delete, which can hang on a dead mount', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo' })
    const { flows, store, rec } = harness([repo, child], { git: { hasUncommitted: false }, holdDeleteLog: new Promise(() => {}) })

    await flows.archiveWorktree(child)

    expect((store.list[1] as Workspace).archivedAt).not.toBeNull()
    expect(rec.deletedLogs).toEqual([`${HOME}/wt`])
  })

  it('does not tear down a session for an archive that never landed', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo' })
    const { flows, store, rec } = harness([repo, child])
    store.writeOutcome = 'failed'

    await flows.archiveWorktree(child)

    expect(rec.evictedSessions).toEqual([])
    expect(rec.deletedLogs).toEqual([])
  })
})

describe('the archive command', () => {
  const repo = workspace({ id: 'repo' })

  it('runs before the archive is written and the session evicted', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archiveCommand: 'docker compose down' })
    const { flows, store, rec, events } = harness([repo, child])

    await flows.archiveWorktree(child)

    expect(rec.archiveCommands).toEqual([{ id: 'wt', command: 'docker compose down' }])
    expect(events.filter((e) => ['runArchiveCommand', 'store.write', 'evictSession'].includes(e))).toEqual([
      'runArchiveCommand',
      'store.write',
      'evictSession',
    ])
    expect((store.list[1] as Workspace).archivedAt).not.toBeNull()
  })

  it('runs for a plain worktree and after a dirty confirmation too', async () => {
    const plain = workspace({ id: 'p', parentID: 'repo', plainWorktree: true, archiveCommand: 'stop-p' })
    const dirty = workspace({ id: 'd', parentID: 'repo', archiveCommand: 'stop-d' })
    const { flows, rec } = harness([repo, plain, dirty], { git: { hasUncommitted: true } })

    await flows.archiveWorktree(plain)
    await flows.archiveWorktree(dirty)
    expect(rec.archiveCommands.map((r) => r.id)).toEqual(['p'])
    await flows.commitArchive(dirty)

    expect(rec.archiveCommands.map((r) => r.id)).toEqual(['p', 'd'])
  })

  it('reports a failure and archives anyway', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archiveCommand: 'stop' })
    const { flows, store, rec } = harness([repo, child], { archiveCommandFailure: 'it broke' })

    await flows.archiveWorktree(child)

    expect(flows.errors).toEqual(['it broke'])
    expect((store.list[1] as Workspace).archivedAt).not.toBeNull()
    expect(rec.evictedSessions).toEqual(['wt'])
  })

  it('spins while it runs, so a second click is swallowed', async () => {
    const hold = deferred<void>()
    const plain = workspace({ id: 'p', parentID: 'repo', plainWorktree: true, archiveCommand: 'stop' })
    const { flows, rec } = harness([repo, plain], { holdArchiveCommand: hold.promise })

    const first = flows.archiveWorktree(plain)
    expect(flows.archivingIDs.has('p')).toBe(true)
    const second = flows.archiveWorktree(plain)
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.archiveCommands).toHaveLength(1)
    expect(flows.archivingIDs.size).toBe(0)
  })

  it('holds the gate for a git worktree until the archive is written', async () => {
    const hold = deferred<void>()
    const child = workspace({ id: 'wt', parentID: 'repo', archiveCommand: 'stop' })
    const { flows, rec } = harness([repo, child], { holdArchiveCommand: hold.promise })

    const first = flows.archiveWorktree(child)
    await until(() => rec.archiveCommands.length === 1)
    const second = flows.archiveWorktree(child)
    expect(flows.archivingIDs.has('wt')).toBe(true)
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.dirtyChecks).toHaveLength(1)
    expect(rec.archiveCommands).toHaveLength(1)
    expect(flows.archivingIDs.size).toBe(0)
  })

  it('runs once for two confirmations of the same dirty worktree', async () => {
    const hold = deferred<void>()
    const child = workspace({ id: 'wt', parentID: 'repo', archiveCommand: 'stop' })
    const { flows, rec } = harness([repo, child], { holdArchiveCommand: hold.promise })

    const first = flows.commitArchive(child)
    const second = flows.commitArchive(child)
    hold.resolve()
    await Promise.all([first, second])

    expect(rec.archiveCommands).toHaveLength(1)
  })

  it('does not run for a worktree that is already archived', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archiveCommand: 'stop', archivedAt: 1 })
    const { flows, rec } = harness([repo, child])

    await flows.commitArchive(child)

    expect(rec.archiveCommands).toEqual([])
  })

  it('does not run for a stale copy of a worktree the store already archived', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archiveCommand: 'stop' })
    const { flows, rec } = harness([repo, { ...child, archivedAt: 1 }])

    await flows.commitArchive(child)

    expect(rec.archiveCommands).toEqual([])
  })

  it('does not run a blank command', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archiveCommand: '   ' })
    const { flows, store, rec } = harness([repo, child])

    await flows.archiveWorktree(child)

    expect(rec.archiveCommands).toEqual([])
    expect((store.list[1] as Workspace).archivedAt).not.toBeNull()
  })

  it('is not copied into a plain worktree, which shares the parent folder', async () => {
    const parent = workspace({ id: 'repo', archiveCommand: 'npx wp-env stop' })
    const { flows, store, rec } = harness([parent])

    await flows.createWorktree({ kind: 'blank', name: 'notes' }, '', parent)
    const plain = store.list.find((w) => w.name === 'notes')!
    await flows.archiveWorktree(plain)

    expect(plain.plainWorktree).toBe(true)
    expect(plain.archiveCommand).toBeNull()
    expect(rec.archiveCommands).toEqual([])
  })

  it('is copied from the parent into a new worktree', async () => {
    const parent = workspace({ id: 'repo', archiveCommand: 'npx wp-env stop' })
    const { flows, store } = harness([parent], { gitPaths: ['/Users/me/repo'] })

    await flows.createBlankWorktree('fix', parent)

    expect(store.list.find((w) => w.name === 'fix')?.archiveCommand).toBe('npx wp-env stop')
  })
})

describe('the dirty-archive queue', () => {
  const repo = workspace({ id: 'repo' })
  const first = workspace({ id: 'wt1', parentID: 'repo' })
  const second = workspace({ id: 'wt2', parentID: 'repo' })

  it('presents each queued worktree in turn rather than dropping one', async () => {
    // Three, not two: with only two, one prompt is shown and one waits, so a single-slot field and
    // a queue behave identically. The third is the one a single slot would silently overwrite.
    const third = workspace({ id: 'wt3', parentID: 'repo' })
    const { flows } = harness([repo, first, second, third], { git: { hasUncommitted: true } })

    await flows.archiveWorktree(first)
    await flows.archiveWorktree(second)
    await flows.archiveWorktree(third)
    expect(flows.confirmingDirtyArchive?.id).toBe('wt1')

    flows.advanceDirtyArchiveQueue()
    expect(flows.confirmingDirtyArchive?.id).toBe('wt2')

    flows.advanceDirtyArchiveQueue()
    expect(flows.confirmingDirtyArchive?.id).toBe('wt3')

    flows.advanceDirtyArchiveQueue()
    expect(flows.confirmingDirtyArchive).toBeNull()
  })

  it('ignores a second click for the worktree already being confirmed', async () => {
    const { flows } = harness([repo, first], { git: { hasUncommitted: true } })

    await flows.archiveWorktree(first)
    await flows.archiveWorktree(first)

    flows.advanceDirtyArchiveQueue()
    expect(flows.confirmingDirtyArchive).toBeNull()
  })

  it('ignores a second click for a worktree already waiting in the queue', async () => {
    const { flows } = harness([repo, first, second], { git: { hasUncommitted: true } })

    await flows.archiveWorktree(first)
    await flows.archiveWorktree(second)
    await flows.archiveWorktree(second)

    flows.advanceDirtyArchiveQueue()
    expect(flows.confirmingDirtyArchive?.id).toBe('wt2')
    flows.advanceDirtyArchiveQueue()
    expect(flows.confirmingDirtyArchive).toBeNull()
  })

  it('advances idempotently, so both the button and the dismissal may call it', async () => {
    const { flows } = harness([repo, first, second], { git: { hasUncommitted: true } })

    await flows.archiveWorktree(first)
    await flows.archiveWorktree(second)
    flows.advanceDirtyArchiveQueue()
    flows.advanceDirtyArchiveQueue()
    flows.advanceDirtyArchiveQueue()

    expect(flows.confirmingDirtyArchive).toBeNull()
  })
})

// MARK: - Permanent delete and purge

describe('permanentlyDeleteWorktree', () => {
  const repo = workspace({ id: 'repo' })

  it('asks before anything is evicted, and a decline leaves everything alone', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const { flows, store, rec } = harness([repo, child], { confirm: false })

    await flows.permanentlyDeleteWorktree(child, false)

    expect(rec.confirms).toEqual(['wt'])
    expect(rec.removeWorktree).toEqual([])
    expect(rec.evictedState).toEqual([])
    expect(store.list).toHaveLength(2)
  })

  it('confirms before the eviction that would drop an unsaved buffer, on every route', async () => {
    // The plain route drops the entry immediately, with no git step in front of it, so it is the
    // one where a confirmation asked "later" is asked after the damage.
    const plain = workspace({ id: 'p', parentID: 'repo', plainWorktree: true, archivedAt: 1 })
    const plainRun = harness([repo, plain])
    await plainRun.flows.permanentlyDeleteWorktree(plain, false)
    expect(plainRun.events).toEqual(['confirm', 'store.write', 'evictPersistedState', 'removeSpace'])

    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const gitRun = harness([repo, child])
    await gitRun.flows.permanentlyDeleteWorktree(child, false)
    expect(gitRun.events.indexOf('confirm')).toBe(0)
    expect(gitRun.events.indexOf('evictPersistedState')).toBeGreaterThan(0)
  })

  it('removes the git worktree, then reclaims the state and drops the entry', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const { flows, store, rec } = harness([repo, child])

    await flows.permanentlyDeleteWorktree(child, false)

    expect(rec.removeWorktree).toEqual([
      { path: '/Users/me/wt', repo: '/Users/me/repo', force: false },
    ])
    expect(store.list.map((entry) => entry.id)).toEqual(['repo'])
    expect(rec.evictedState).toEqual(['wt'])
    expect(rec.removedSpaces).toEqual(['wt'])
  })

  it('never aims git at the shared folder of a plain worktree', async () => {
    const plain = workspace({ id: 'p', parentID: 'repo', plainWorktree: true, archivedAt: 1 })
    const { flows, store, rec } = harness([repo, plain])

    await flows.permanentlyDeleteWorktree(plain, false)

    expect(rec.removeWorktree).toEqual([])
    expect(store.list.map((entry) => entry.id)).toEqual(['repo'])
    expect(rec.evictedState).toEqual(['p'])
    expect(rec.removedSpaces).toEqual(['p'])
  })

  it('drops a hand-edited orphan whose parent repo is not in the list', async () => {
    const orphan = workspace({ id: 'wt', parentID: 'ghost', archivedAt: 1 })
    const { flows, store, rec } = harness([repo, orphan])

    await flows.permanentlyDeleteWorktree(orphan, false)

    expect(rec.removeWorktree).toEqual([])
    expect(store.list.map((entry) => entry.id)).toEqual(['repo'])
    expect(rec.evictedState).toEqual(['wt'])
  })

  it('surfaces a git failure and keeps the entry while the directory is still there', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const { flows, store, rec } = harness([repo, child], {
      git: { removeResult: { ok: false, message: 'worktree is dirty' } },
      existingDirectories: ['/Users/me/wt'],
    })

    await flows.permanentlyDeleteWorktree(child, false)

    expect(flows.errors).toEqual(['worktree is dirty'])
    expect(store.list).toHaveLength(2)
    expect(rec.evictedState).toEqual([])
  })

  it('drops the entry anyway when the directory is already gone, so the purge cannot wedge', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const { flows, store, rec } = harness([repo, child], {
      git: { removeResult: { ok: false, message: 'is not a working tree' } },
      existingDirectories: [],
    })

    await flows.permanentlyDeleteWorktree(child, false)

    expect(flows.errors).toEqual([])
    expect(store.list.map((entry) => entry.id)).toEqual(['repo'])
    expect(rec.evictedState).toEqual(['wt'])
  })

  it('stays quiet when the caller suppressed the error', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const { flows, store } = harness([repo, child], {
      git: { removeResult: { ok: false, message: 'worktree is dirty' } },
      existingDirectories: ['/Users/me/wt'],
    })

    await flows.permanentlyDeleteWorktree(child, true, true)

    expect(flows.errors).toEqual([])
    expect(store.list).toHaveLength(2)
  })

  it('keeps the entry and reports when the config write fails, sidecar included', async () => {
    const plain = workspace({ id: 'p', name: 'drafting', parentID: 'repo', plainWorktree: true, archivedAt: 1 })
    const { flows, store, rec } = harness([repo, plain])
    store.writeOutcome = 'failed'

    await flows.permanentlyDeleteWorktree(plain, false)

    expect(store.list).toHaveLength(2)
    expect(rec.removedSpaces).toEqual([])
    expect(rec.evictedState).toEqual([])
    expect(flows.errors).toHaveLength(1)
    expect(flows.errors[0]).toContain('drafting')
  })

  it('reports nothing when another window already dropped the entry — it already reclaimed', async () => {
    const child = workspace({ id: 'wt', parentID: 'repo', archivedAt: 1 })
    const { flows, store, rec } = harness([repo, child])
    // Stand in for a second window's successful delete landing first: the row is gone by the time
    // this flow's own `mutate` runs, so `remove` finds nothing to filter out and refuses.
    store.beforeApply = () => {
      store.beforeApply = null
      store.list = store.list.filter((entry) => entry.id !== 'wt')
    }

    await flows.permanentlyDeleteWorktree(child, false)

    expect(flows.errors).toEqual([])
    expect(rec.removedSpaces).toEqual([])
    expect(rec.evictedState).toEqual([])
  })
})

describe('purgeExpiredArchives', () => {
  it('force-removes each expired archive without prompting or alerting', async () => {
    const repo = workspace({ id: 'repo' })
    const one = workspace({ id: 'wt1', parentID: 'repo', archivedAt: 1 })
    const two = workspace({ id: 'wt2', parentID: 'repo', archivedAt: 1 })
    const { flows, store, rec } = harness([repo, one, two], {
      git: { removeResult: { ok: false, message: 'still dirty' } },
      existingDirectories: ['/Users/me/wt2'],
    })

    await flows.purgeExpiredArchives(['wt1', 'wt2', 'never-existed'])

    expect(rec.confirms).toEqual([])
    expect(rec.removeWorktree.map((call) => call.force)).toEqual([true, true])
    // wt1's directory is gone, so its entry drops despite git's failure; wt2's is still there.
    expect(store.list.map((entry) => entry.id)).toEqual(['repo', 'wt2'])
    expect(flows.errors).toEqual([])
  })
})

// MARK: - Action-time mutability

describe('an unparseable config', () => {
  const repo = workspace({ id: 'repo' })

  it('is a quiet no-op for an issue worktree, not a spurious "couldn\'t add"', async () => {
    const { flows, store, rec } = harness([repo], { gitPaths: ['/Users/me/repo'] })
    store.readable = false

    await flows.openIssueInWorktree({ worktreeName: 'issue-gh-7' }, repo)

    expect(rec.addWorktree).toEqual([])
    expect(flows.errors).toEqual([])
  })

  it('is a quiet no-op for adoption and for a plain worktree', async () => {
    const notes = workspace({ id: 'notes' })
    const { flows, store, rec } = harness([repo, notes], { gitPaths: ['/Users/me/repo-worktrees/a'] })
    store.readable = false

    await flows.openExistingWorktree({ path: '/Users/me/repo-worktrees/a', branch: 'a' }, repo)
    await flows.createWorktree(blank('drafting'), '', notes)

    expect(rec.selected).toEqual([])
    expect(rec.ensured).toEqual([])
    expect(flows.errors).toEqual([])
  })
})

// MARK: - Issue and pull-request ladders

describe('openIssueInWorktree', () => {
  const repo = workspace({ id: 'repo' })

  it('selects the worktree the issue already has, without touching git', async () => {
    const existing = workspace({ id: 'wt', name: 'issue-gh-7', parentID: 'repo' })
    const { flows, rec } = harness([repo, existing], { gitPaths: ['/Users/me/repo'] })

    await flows.openIssueInWorktree({ worktreeName: 'issue-gh-7' }, repo)

    expect(rec.selected).toEqual(['wt'])
    expect(rec.addWorktree).toEqual([])
  })

  it('attaches an existing branch and creates one otherwise', async () => {
    const { flows, rec } = harness([repo], {
      gitPaths: ['/Users/me/repo'],
      git: { existingBranches: ['issue-gh-7'] },
    })

    await flows.openIssueInWorktree({ worktreeName: 'issue-gh-7' }, repo)
    await flows.openIssueInWorktree({ worktreeName: 'issue-gh-8' }, repo)

    expect(rec.addWorktree.map((call) => call.branch)).toEqual(['issue-gh-7', 'issue-gh-8'])
    expect(rec.addWorktree.map((call) => call.newBranch)).toEqual([false, true])
  })
})

describe('createWorktree in the background', () => {
  const repo = workspace({ id: 'repo' })

  it.each([
    ['an issue', { kind: 'issue', issue: { worktreeName: 'issue-gh-7' } }, 'issue-gh-7'],
    ['a pull request', { kind: 'pullRequest', pullRequest: { number: 12, worktreeName: 'pr-12' } }, 'pr-12'],
  ] as const)('adds the worktree for %s without selecting it', async (_label, source, name) => {
    const { flows, rec, store } = harness([repo], { gitPaths: ['/Users/me/repo'] })

    await flows.createWorktree(source, '', repo, true)

    expect(store.list.some((candidate) => candidate.name === name)).toBe(true)
    expect(rec.selected).toEqual([])
    // Positive control: the same source in the foreground does select.
    await flows.createWorktree(source, '', repo)
    expect(rec.selected).toHaveLength(1)
  })

  it.each([
    ['an issue', { kind: 'issue', issue: { worktreeName: 'issue-gh-7' } }, 'issue-gh-7'],
    ['a pull request', { kind: 'pullRequest', pullRequest: { number: 12, worktreeName: 'pr-12' } }, 'pr-12'],
  ] as const)('leaves the worktree %s already has unselected', async (_label, source, name) => {
    const existing = workspace({ id: 'wt', name, parentID: 'repo' })
    const { flows, rec } = harness([repo, existing], { gitPaths: ['/Users/me/repo'] })

    await flows.createWorktree(source, '', repo, true)
    expect(rec.selected).toEqual([])

    await flows.createWorktree(source, '', repo)
    expect(rec.selected).toEqual(['wt'])
  })

  it('adds a plain worktree for a card without selecting it, and leaves it unselected when re-picked', async () => {
    const { flows, rec, store } = harness([repo])
    const card = { kind: 'issue', issue: { worktreeName: 'card-fz-3' } } as const

    await flows.createWorktree(card, '', repo, true)
    expect(store.list.some((candidate) => candidate.name === 'card-fz-3')).toBe(true)
    await flows.createWorktree(card, '', repo, true)
    expect(rec.selected).toEqual([])

    await flows.createWorktree(card, '', repo)
    expect(rec.selected).toHaveLength(1)
  })

  it.each([
    ['blank', { kind: 'blank', name: 'ember' }],
    ['prompt', { kind: 'prompt', name: 'ember', contents: 'hi' }],
  ] as const)('honours the flag for a %s source too', async (_label, source) => {
    const { flows, rec, store } = harness([repo], { gitPaths: ['/Users/me/repo'] })

    await flows.createWorktree(source, '', repo, true)

    expect(store.list.some((candidate) => candidate.name === 'ember')).toBe(true)
    expect(rec.selected).toEqual([])
  })

  it('adopts an existing worktree without selecting it, and leaves it unselected when re-picked', async () => {
    const directory = '/Users/me/repo-worktrees/alpha'
    const { flows, rec, store } = harness([repo], { gitPaths: ['/Users/me/repo', directory] })
    const source = { kind: 'existing', worktree: { path: directory, branch: 'alpha' } } as const

    await flows.createWorktree(source, '', repo, true)
    expect(store.list).toHaveLength(2)
    await flows.createWorktree(source, '', repo, true)
    expect(rec.selected).toEqual([])

    await flows.createWorktree(source, '', repo)
    expect(rec.selected).toHaveLength(1)
  })
})

describe('openPullRequestInWorktree', () => {
  const repo = workspace({ id: 'repo' })

  it('selects the worktree the PR already has, and runs nothing', async () => {
    const existing = workspace({ id: 'wt', name: 'pr-12', parentID: 'repo' })
    const { flows, rec } = harness([repo, existing], { gitPaths: ['/Users/me/repo'] })

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)

    expect(rec.selected).toEqual(['wt'])
    // Not flagged: this worktree already existed, so nothing here knows it still has a PR.
    expect(rec.selectedOnPullRequest).toEqual([])
    expect(flows.errors).toEqual([])
    expect(rec.addPullRequestWorktree).toEqual([])
  })

  // #103: the flag that opens the new worktree on its PR view, and which no other source sets.
  it('marks the fresh child as a pull request selection, where a blank worktree is not', async () => {
    const { flows, rec, store } = harness([repo])

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)
    const child = store.list.find((candidate) => candidate.name === 'pr-12')
    expect(rec.selectedOnPullRequest).toEqual([child?.id])

    await flows.createBlankWorktree('plain', repo)
    expect(rec.selected).toHaveLength(2)
    expect(rec.selectedOnPullRequest).toHaveLength(1)
  })

  it('checks out under the worktrees folder when one is set', async () => {
    const { flows, rec } = harness([repo], { gitPaths: ['/Users/me/repo'], worktreesFolder: '/Users/Shared/wt' })

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)

    expect(rec.addPullRequestWorktree.map((call) => call.path)).toEqual(['/Users/Shared/wt/repo/pr-12'])
  })

  it("checks out into <repo>-worktrees/pr-<n> with the parent's resolved gh and remote", async () => {
    const remote = workspace({ id: 'repo', path: '~/OrbStack/vm/repo', remoteCommand: 'orb -m vm', ghCommand: '  ghe  ' })
    const { flows, rec } = harness([remote])

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, remote)

    expect(rec.addPullRequestWorktree).toEqual([
      { number: 12, path: '/Users/me/OrbStack/vm/repo-worktrees/pr-12', repo: '/Users/me/OrbStack/vm/repo', gh: 'ghe', remote: 'orb -m vm' },
    ])
    expect(rec.addWorktree).toEqual([])
  })

  it('runs bare gh, unprefixed, for a local parent with no override', async () => {
    const { flows, rec } = harness([repo])

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)

    expect(rec.addPullRequestWorktree.map((call) => [call.gh, call.remote])).toEqual([['gh', null]])
  })

  it('inserts and selects the child, with the parent commands, remote and gh snapshots', async () => {
    const commands = [{ name: 'build', command: 'make', shortcut: null }]
    const parent = workspace({ id: 'repo', path: '~/OrbStack/vm/repo', remoteCommand: 'orb -m vm', ghCommand: 'ghe', commands })
    const { flows, store, rec } = harness([parent])

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, parent)

    const child = store.list.find((candidate) => candidate.name === 'pr-12')
    expect(child).toMatchObject({
      parentID: 'repo',
      path: '~/OrbStack/vm/repo-worktrees/pr-12',
      remoteCommand: 'orb -m vm',
      ghCommand: 'ghe',
      commands,
      plainWorktree: false,
    })
    expect(rec.selected).toEqual([child!.id])
    expect(flows.errors).toEqual([])
  })

  it('reports the checkout failure and inserts nothing', async () => {
    const message = 'Could not check out PR #12: gh timed out.'
    const { flows, store, rec } = harness([repo], { git: { pullRequestResult: { ok: false, message } } })

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, repo)

    expect(flows.errors).toEqual([message])
    expect(store.list).toHaveLength(1)
    expect(rec.selected).toEqual([])
  })

  it('is refused by the remote bridge check before anything runs', async () => {
    const remote = workspace({ id: 'repo', path: '~/OrbStack/vm/repo', remoteCommand: 'orb -m vm' })
    const { flows, rec } = harness([remote], { bridgeRefusal: 'sudo ln -sfn / …' })

    await flows.openPullRequestInWorktree({ number: 12, worktreeName: 'pr-12' }, remote)

    expect(rec.addPullRequestWorktree).toEqual([])
    expect(flows.errors).toEqual(['sudo ln -sfn / …'])
  })

  it('is what createWorktree runs for a pullRequest source on a repo', async () => {
    const { flows, rec } = harness([repo], { gitPaths: ['/Users/me/repo'] })

    await flows.createWorktree({ kind: 'pullRequest', pullRequest: { number: 12, worktreeName: 'pr-12' } }, '', repo)

    expect(rec.addPullRequestWorktree.map((call) => call.number)).toEqual([12])
  })
})

describe("the creation flows' browserURL snapshot", () => {
  it('a blank worktree, an adopted existing worktree and a plain worktree carry the parent browserURL', async () => {
    const repo = workspace({ id: 'repo', browserURL: 'http://localhost:3000' })
    const notes = workspace({ id: 'notes', browserURL: 'http://localhost:5173' })
    const { flows, store } = harness([repo, notes], { gitPaths: ['/Users/me/repo', '/elsewhere/wt'] })

    await flows.createBlankWorktree('fix', repo)
    await flows.openExistingWorktree({ path: '/elsewhere/wt', branch: 'wt' }, repo)
    await flows.createWorktree(blank('drafting'), '', notes)

    expect(store.list.filter((w) => w.parentID !== null).map((w) => [w.name, w.plainWorktree, w.browserURL])).toEqual([
      ['fix', false, 'http://localhost:3000'],
      ['wt', false, 'http://localhost:3000'],
      ['drafting', true, 'http://localhost:5173'],
    ])
  })
})

describe("the creation flows' claudeCommand snapshot", () => {
  it('a blank worktree, an adopted existing worktree and a plain worktree carry the parent claudeCommand', async () => {
    const repo = workspace({ id: 'repo', claudeCommand: 'sv claude' })
    const notes = workspace({ id: 'notes', claudeCommand: 'claude --model opus' })
    const { flows, store } = harness([repo, notes], { gitPaths: ['/Users/me/repo', '/elsewhere/wt'] })

    await flows.createBlankWorktree('fix', repo)
    await flows.openExistingWorktree({ path: '/elsewhere/wt', branch: 'wt' }, repo)
    await flows.createWorktree(blank('drafting'), '', notes)

    expect(store.list.filter((w) => w.parentID !== null).map((w) => [w.name, w.claudeCommand])).toEqual([
      ['fix', 'sv claude'],
      ['wt', 'sv claude'],
      ['drafting', 'claude --model opus'],
    ])
  })

  it('copies the settings the store holds at insert time, not the copy the flow was handed', async () => {
    const repo = workspace({ id: 'repo', claudeCommand: 'sv claude' })
    const notes = workspace({ id: 'notes', claudeCommand: 'sv claude' })
    const { flows, store } = harness([repo, notes], { gitPaths: ['/Users/me/repo', '/elsewhere/wt'] })

    await flows.createBlankWorktree('fix', { ...repo, claudeCommand: null })
    await flows.openExistingWorktree({ path: '/elsewhere/wt', branch: 'wt' }, { ...repo, claudeCommand: null })
    await flows.createWorktree(blank('drafting'), '', { ...notes, claudeCommand: null })

    expect(store.list.filter((w) => w.parentID !== null).map((w) => [w.name, w.claudeCommand])).toEqual([
      ['fix', 'sv claude'],
      ['wt', 'sv claude'],
      ['drafting', 'sv claude'],
    ])
  })

  it('gives the child the path and remote command the flow checked', async () => {
    const repo = workspace({ id: 'repo', remoteCommand: 'orb -m vm' })
    const notes = workspace({ id: 'notes', path: '~/notes-moved' })
    const { flows, store, rec } = harness([repo, notes], { gitPaths: ['/Users/me/repo', '/elsewhere/wt'] })

    // A queued git flow re-reads its parent and probes the bridge with that copy, so the store's
    // remote command is the one checked. A plain worktree is never queued and keeps the one handed.
    await flows.createBlankWorktree('fix', { ...repo, remoteCommand: null })
    await flows.openExistingWorktree({ path: '/elsewhere/wt', branch: 'wt' }, { ...repo, remoteCommand: null })
    await flows.createWorktree(blank('drafting'), '', { ...notes, path: '~/notes' })

    expect(rec.bridgeChecks.map((check) => check.remote)).toEqual(['orb -m vm', 'orb -m vm'])
    expect(store.list.filter((w) => w.parentID !== null).map((w) => [w.name, w.path, w.remoteCommand])).toEqual([
      ['fix', expect.any(String), 'orb -m vm'],
      ['wt', '/elsewhere/wt', 'orb -m vm'],
      ['drafting', '~/notes', null],
    ])
  })
})

describe("the other creation flows' gh snapshot", () => {
  it('a blank worktree and an adopted existing worktree carry the parent ghCommand', async () => {
    const parent = workspace({ id: 'repo', ghCommand: 'ghe' })
    const { flows, store } = harness([parent], { gitPaths: ['/Users/me/repo', '/elsewhere/wt'] })

    await flows.createBlankWorktree('fix', parent)
    await flows.openExistingWorktree({ path: '/elsewhere/wt', branch: 'wt' }, parent)

    expect(store.list.filter((w) => w.parentID === 'repo').map((w) => [w.name, w.ghCommand])).toEqual([
      ['fix', 'ghe'],
      ['wt', 'ghe'],
    ])
  })
})
