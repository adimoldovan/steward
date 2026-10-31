import { describe, expect, it } from 'vitest'
import { AutoPullCoordinator } from '../../../src/main/autoPull.ts'
import type { AutoPullStatusMap } from '../../../src/shared/autoPull.ts'
import type { GitNetworkOutcome } from '../../../src/shared/gitNetwork.ts'
import type { Workspace } from '../../../src/shared/workspace.ts'

/**
 * `autoPull.ts`'s policy, with the pull, the workspace lookup, the git-repository predicate and the
 * clock all faked — no git, no timers. Each eligibility clause gets a test of its own, so a mutation
 * of any single one reddens a test named for it rather than hiding behind a neighbour.
 */

const INTERVAL = 60_000

function workspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: 'w1',
    name: 'steward',
    path: '~/code/steward',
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

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

interface Harness {
  readonly coordinator: AutoPullCoordinator
  /** The repo path of every pull the policy started, in order. */
  readonly pulls: string[]
  /** Every published status map, in order — the wire payload `ipc.ts` broadcasts. */
  readonly pushes: AutoPullStatusMap[]
  /** The git-repository predicate's answer, mutable so a test can make a folder become a repo. */
  readonly repoIDs: string[]
  /** Call counts on the two config-reading deps, so a test can prove the throttle pre-check skips them. */
  workspaceCalls: number
  gitRepoIDsCalls: number
  nudges: number
  now: number
  /** The outcome an unheld pull resolves with. */
  outcome: GitNetworkOutcome
  /** While true, a pull hangs until `settle` is called — a slow fetch, without a timer. */
  hold: boolean
  settle: (outcome: GitNetworkOutcome) => Promise<void>
}

function harness(
  options: { workspaces?: Workspace[]; gitRepoIDs?: string[]; minIntervalMs?: number } = {},
): Harness {
  const workspaces = options.workspaces ?? [workspace()]
  const repoIDs = [...(options.gitRepoIDs ?? ['w1'])]
  let release: ((outcome: GitNetworkOutcome) => void) | null = null
  const state: Harness = {
    coordinator: null as unknown as AutoPullCoordinator,
    pulls: [],
    repoIDs: repoIDs,
    pushes: [],
    workspaceCalls: 0,
    gitRepoIDsCalls: 0,
    nudges: 0,
    now: 0,
    outcome: { ok: true },
    hold: false,
    settle: async (outcome) => {
      release?.(outcome)
      release = null
      await tick()
    },
  }
  const coordinator = new AutoPullCoordinator(
    {
      home: '/Users/test',
      workspace: (id) => {
        state.workspaceCalls += 1
        return Promise.resolve(workspaces.find((candidate) => candidate.id === id) ?? null)
      },
      gitRepoIDs: () => {
        state.gitRepoIDsCalls += 1
        return Promise.resolve([...repoIDs])
      },
      pull: (repo) => {
        state.pulls.push(repo)
        if (!state.hold) return Promise.resolve(state.outcome)
        return new Promise<GitNetworkOutcome>((resolve) => {
          release = resolve
        })
      },
      onDidPull: () => {
        state.nudges += 1
      },
    },
    options.minIntervalMs ?? INTERVAL,
    () => state.now,
  )
  coordinator.onChange(() => state.pushes.push(coordinator.statuses))
  return Object.assign(state, { coordinator })
}

describe('eligibility', () => {
  it('pulls an eligible workspace, at its expanded path', async () => {
    const h = harness()

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual(['/Users/test/code/steward'])
  })

  it('refuses a workspace whose auto-pull setting is off', async () => {
    const h = harness({ workspaces: [workspace({ autoPullOnActivate: false })] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual([])
  })

  // An absent setting reads as on (`autoPullsOnActivate`), so the common config still pulls.
  it('pulls a workspace whose auto-pull setting is absent', async () => {
    const h = harness({ workspaces: [workspace({ autoPullOnActivate: null })] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toHaveLength(1)
  })

  // A Mac-side pull with the Mac's credentials against the VM's repo — a deliberate limit in docs/implementation-notes.md.
  it('refuses a remote workspace', async () => {
    const h = harness({ workspaces: [workspace({ remoteCommand: 'orb -m dev-vm' })] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual([])
  })

  it('refuses a workspace that is not a git repository', async () => {
    const h = harness({ gitRepoIDs: [] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual([])
  })

  it('refuses an archived worktree', async () => {
    const h = harness({ workspaces: [workspace({ parentID: 'p', archivedAt: 1 })] })

    await h.coordinator.activate('w1')

    expect(h.pulls).toEqual([])
  })

  it('refuses an id that names no workspace', async () => {
    const h = harness()

    await h.coordinator.activate('gone')

    expect(h.pulls).toEqual([])
  })

  /**
   * The in-flight guard on its own: the clock is advanced *past* the interval while the pull hangs,
   * so the throttle cannot be what refuses the second activation.
   */
  it('refuses a second activation while a pull is still running', async () => {
    const h = harness()
    h.hold = true
    void h.coordinator.activate('w1')
    await tick()
    expect(h.pulls).toHaveLength(1)

    h.now = INTERVAL * 10
    // Not awaited: without the guard this starts a second pull that never resolves, and the test
    // has to fail on its own assertion rather than on a timeout.
    void h.coordinator.activate('w1')
    await tick()

    expect(h.pulls).toHaveLength(1)
  })

  it('refuses an activation within the throttle interval of the last pull', async () => {
    const h = harness()
    await h.coordinator.activate('w1')

    h.now = INTERVAL - 1
    await h.coordinator.activate('w1')

    expect(h.pulls).toHaveLength(1)
  })

  it('pulls again at exactly the throttle interval', async () => {
    const h = harness()
    await h.coordinator.activate('w1')

    h.now = INTERVAL
    await h.coordinator.activate('w1')

    expect(h.pulls).toHaveLength(2)
  })

  /**
   * The throttle clock is stamped *before* the pull, not after it finishes. A pull that takes 1s
   * makes the two orderings disagree at exactly one interval after the pull *started*: stamped
   * before, that is due; stamped after, it is still 1s short.
   */
  it('stamps the throttle clock when the pull starts, not when it finishes', async () => {
    const h = harness()
    h.hold = true
    void h.coordinator.activate('w1')
    await tick()
    h.now = 1_000
    h.hold = false
    await h.settle({ ok: true })
    expect(h.pulls).toHaveLength(1)

    h.now = INTERVAL
    await h.coordinator.activate('w1')

    expect(h.pulls).toHaveLength(2)
  })
})

describe('throttle pre-check', () => {
  it('skips the config read entirely on an activation still inside the throttle interval', async () => {
    const h = harness()
    await h.coordinator.activate('w1')
    expect(h.workspaceCalls).toBe(1)
    expect(h.gitRepoIDsCalls).toBe(1)

    h.now = INTERVAL - 1
    await h.coordinator.activate('w1')

    expect(h.workspaceCalls).toBe(1)
    expect(h.gitRepoIDsCalls).toBe(1)
    expect(h.pulls).toHaveLength(1)
  })

  it('reads the config again once the throttle interval has passed', async () => {
    const h = harness()
    await h.coordinator.activate('w1')
    expect(h.workspaceCalls).toBe(1)

    h.now = INTERVAL
    await h.coordinator.activate('w1')

    expect(h.workspaceCalls).toBe(2)
    expect(h.gitRepoIDsCalls).toBe(2)
    expect(h.pulls).toHaveLength(2)
  })
})

describe('outcomes', () => {
  it('publishes inProgress while the pull runs', async () => {
    const h = harness()
    h.hold = true

    void h.coordinator.activate('w1')
    await tick()

    expect(h.coordinator.statuses).toEqual({ w1: { kind: 'inProgress' } })
  })

  it('clears the status and nudges the branch refresh on a successful pull', async () => {
    const h = harness()
    h.outcome = { ok: true }

    await h.coordinator.activate('w1')

    expect(h.coordinator.statuses).toEqual({})
    expect(h.nudges).toBe(1)
  })

  // `skipped` (no upstream) is not an error: clear, and light nothing.
  it('clears the status and nudges nothing on a skipped pull', async () => {
    const h = harness()
    h.outcome = { ok: false, skipped: true, message: 'Nothing to pull: the current branch has no upstream configured.' }

    await h.coordinator.activate('w1')

    expect(h.coordinator.statuses).toEqual({})
    expect(h.nudges).toBe(0)
  })

  it("keeps git's own message as a failed status, and nudges nothing", async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nfatal: refusing to merge unrelated histories' }

    await h.coordinator.activate('w1')

    expect(h.coordinator.statuses).toEqual({
      w1: { kind: 'failed', message: 'Could not pull:\nfatal: refusing to merge unrelated histories' },
    })
    expect(h.nudges).toBe(0)
  })

  // A failure clears on the next pull that works, rather than sticking for the app's lifetime.
  it('clears a failed status on the next successful pull', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')
    expect(h.coordinator.statuses).toEqual({ w1: { kind: 'failed', message: 'Could not pull:\nboom' } })

    h.now = INTERVAL
    h.outcome = { ok: true }
    await h.coordinator.activate('w1')

    expect(h.coordinator.statuses).toEqual({})
  })
})

describe('activateLast', () => {
  it('replays the last activated id, so the foreground trigger needs no selection of its own', async () => {
    const h = harness({ workspaces: [workspace({ id: 'w1' }), workspace({ id: 'w2' })], gitRepoIDs: ['w1', 'w2'] })
    await h.coordinator.activate('w2')

    h.now = INTERVAL
    await h.coordinator.activateLast()

    expect(h.pulls).toHaveLength(2)
  })

  it('does nothing before anything has been activated', async () => {
    const h = harness()

    await h.coordinator.activateLast()

    expect(h.pulls).toEqual([])
  })

  // The id is recorded before the eligibility ladder, not after it: a folder that becomes a repo
  // (or a setting turned back on) is picked up on the next foreground return, with no new selection.
  it('remembers an id whose activation was refused', async () => {
    const h = harness({ gitRepoIDs: [] })
    await h.coordinator.activate('w1')
    expect(h.pulls).toEqual([])

    h.repoIDs.push('w1')
    await h.coordinator.activateLast()

    expect(h.pulls).toHaveLength(1)
  })
})

describe('prune', () => {
  it('drops a deleted id from the status map', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')
    expect(h.coordinator.statuses).toEqual({ w1: { kind: 'failed', message: 'Could not pull:\nboom' } })

    h.coordinator.prune(new Set())

    expect(h.coordinator.statuses).toEqual({})
  })

  /** The throttle clock has no getter, so the observable is that the id is no longer throttled. */
  it('drops a deleted id from the throttle clock', async () => {
    const h = harness()
    await h.coordinator.activate('w1')
    expect(h.pulls).toHaveLength(1)

    h.coordinator.prune(new Set())
    await h.coordinator.activate('w1')

    expect(h.pulls).toHaveLength(2)
  })

  it('keeps an id that is still in the list', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')

    h.coordinator.prune(new Set(['w1']))

    expect(h.coordinator.statuses).toEqual({ w1: { kind: 'failed', message: 'Could not pull:\nboom' } })
  })

  // This runs on every workspace edit, and the map is published: an unconditional assignment would
  // push on each reorder or rename.
  it('publishes nothing when it drops nothing', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')
    const before = h.pushes.length

    h.coordinator.prune(new Set(['w1']))

    expect(h.pushes).toHaveLength(before)
  })

  it('publishes the pruned map when it does drop something', async () => {
    const h = harness()
    h.outcome = { ok: false, message: 'Could not pull:\nboom' }
    await h.coordinator.activate('w1')
    const before = h.pushes.length

    h.coordinator.prune(new Set())

    expect(h.pushes.length).toBe(before + 1)
    expect(h.pushes[h.pushes.length - 1]).toEqual({})
  })
})
