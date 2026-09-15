import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionManager } from '../../src/main/sessions.ts'
import type { BridgeProbe } from '../../src/main/gitWorktree.ts'
import type { ExistingWorktreesResult } from '../../src/shared/gitWorktree.ts'

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, IpcHandler>() }))

// Same stand-in `ipc.test.ts` uses: `registerWorktreeHandlers` only registers closures at call
// time, so a minimal `ipcMain`/`BrowserWindow`/`dialog` is enough to capture and invoke them — no
// window, no real dialog. The merged `RefreshOnActivation`'s own wiring lives in `ipc.ts` and is
// tested there (`ipc.test.ts`), not here — `worktrees.ts` has no code path that could produce it.
vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showMessageBox: () => Promise.resolve({ response: 1 }) },
}))

const gitFns = vi.hoisted(() => ({
  addWorktree: vi.fn(),
  removeWorktree: vi.fn(),
  currentBranch: vi.fn(),
  renameBranch: vi.fn(),
  existingBranchNames: vi.fn(async () => new Set<string>()),
  existingWorktrees: vi.fn(async (): Promise<ExistingWorktreesResult> => ({ type: 'worktrees', worktrees: [] })),
}))

// Only the methods the tests below drive are mocked ("no real git" per the task brief);
// everything else `gitWorktree.ts` exports — the bridge-message builders, the `BridgeProbe`
// type — passes through untouched.
vi.mock('../../src/main/gitWorktree.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/gitWorktree.ts')>()
  return {
    ...actual,
    addWorktree: gitFns.addWorktree,
    removeWorktree: gitFns.removeWorktree,
    currentBranch: gitFns.currentBranch,
    renameBranch: gitFns.renameBranch,
    existingBranchNames: gitFns.existingBranchNames,
    existingWorktrees: gitFns.existingWorktrees,
  }
})

const {
  composeRemoteBridgeRefusal,
  pushPayload,
  queuedWorktreeGit,
  worktreeStore,
  registerWorktreeHandlers,
  validateNewWorktreeSource,
} = await import('../../src/main/worktrees.ts')

let home: string
let originalHome: string | undefined
let originalConfigDir: string | undefined

beforeEach(async () => {
  handlers.clear()
  gitFns.addWorktree.mockReset().mockResolvedValue({ ok: true })
  gitFns.removeWorktree.mockReset()
  gitFns.currentBranch.mockReset()
  gitFns.renameBranch.mockReset()
  gitFns.existingBranchNames.mockReset().mockResolvedValue(new Set())
  gitFns.existingWorktrees.mockReset().mockResolvedValue({ type: 'worktrees', worktrees: [] })
  originalHome = process.env.HOME
  originalConfigDir = process.env.STEWARDX_CONFIG_DIR
  home = await mkdtemp(join(tmpdir(), 'stewardx-worktrees-'))
  process.env.HOME = home
  process.env.STEWARDX_CONFIG_DIR = join(home, 'stewardx-config')
  await mkdir(process.env.STEWARDX_CONFIG_DIR, { recursive: true })
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalConfigDir === undefined) delete process.env.STEWARDX_CONFIG_DIR
  else process.env.STEWARDX_CONFIG_DIR = originalConfigDir
  await rm(home, { recursive: true, force: true })
})

async function writeWorkspaces(workspaces: unknown[]): Promise<void> {
  await writeFile(join(process.env.STEWARDX_CONFIG_DIR!, 'workspaces.json'), JSON.stringify({ workspaces }))
}

function fakeSessions(): SessionManager {
  return { evictWorkspace: () => {}, write: () => {} } as unknown as SessionManager
}

describe('composeRemoteBridgeRefusal', () => {
  const parentName = 'work-vm'
  const bridgePath = '/Users/adi/OrbStack/dev-vm/srv/app'
  const remote = 'orb -m dev-vm'

  it('is not a bridge path at all: refused before the probe ever runs', async () => {
    const probe = vi.fn()
    const refusal = composeRemoteBridgeRefusal(probe)

    const message = await refusal(parentName, '/Users/adi/code/not-a-bridge', remote)

    expect(message).not.toBeNull()
    expect(message).toContain("isn't an OrbStack bridge path")
    expect(probe).not.toHaveBeenCalled()
  })

  it('the probe answers ready: the fine path, no refusal', async () => {
    const probe = vi.fn(async (): Promise<BridgeProbe> => ({ type: 'ready' }))
    const refusal = composeRemoteBridgeRefusal(probe)

    expect(await refusal(parentName, bridgePath, remote)).toBeNull()
  })

  it('the probe answers missing: the symlink fix, addressed to this machine', async () => {
    const probe = vi.fn(async (): Promise<BridgeProbe> => ({ type: 'missing' }))
    const refusal = composeRemoteBridgeRefusal(probe)

    const message = await refusal(parentName, bridgePath, remote)

    expect(message).toContain('ln -sfn')
    expect(message).toContain('dev-vm')
  })

  it('the probe answers unreachable: no symlink fix offered, the machine’s own detail surfaces', async () => {
    const probe = vi.fn(async (): Promise<BridgeProbe> => ({ type: 'unreachable', detail: 'orb: machine not found' }))
    const refusal = composeRemoteBridgeRefusal(probe)

    const message = await refusal(parentName, bridgePath, remote)

    expect(message).not.toContain('ln -sfn')
    expect(message).toContain('orb: machine not found')
  })
})

// One row per `NewWorktreeSource` kind, each independent: bypassing any single kind's guard
// (e.g. dropping `isWorktreePullRequest`'s check for `pullRequest` alone) reddens only that row,
// not the others — this is the IPC trust boundary for `worktrees:create`/`worktrees:quickCreate`,
// and the renderer's payload is round-tripped through structured clone, never trusted.
const SOURCE_KIND_CASES: ReadonlyArray<{ readonly kind: string; readonly valid: unknown; readonly malformed: unknown }> = [
  { kind: 'blank', valid: { kind: 'blank', name: 'ember' }, malformed: { kind: 'blank' } },
  {
    kind: 'prompt',
    valid: { kind: 'prompt', name: 'ember', contents: 'do the thing' },
    malformed: { kind: 'prompt', name: 'ember' }, // missing contents
  },
  {
    kind: 'issue',
    valid: { kind: 'issue', issue: { worktreeName: 'issue-gh-1' } },
    malformed: { kind: 'issue', issue: {} }, // missing worktreeName
  },
  {
    kind: 'pullRequest',
    valid: { kind: 'pullRequest', pullRequest: { number: 1, worktreeName: 'pr-1' } },
    malformed: { kind: 'pullRequest', pullRequest: { number: 1 } }, // missing worktreeName
  },
  {
    kind: 'existing',
    valid: { kind: 'existing', worktree: { path: '/repo-worktrees/one', branch: 'one' } },
    malformed: { kind: 'existing', worktree: { branch: 'one' } }, // missing path
  },
]

describe('validateNewWorktreeSource', () => {
  for (const { kind, valid, malformed } of SOURCE_KIND_CASES) {
    it(`'${kind}': accepts the well-formed payload and rejects the malformed one`, () => {
      expect(validateNewWorktreeSource(valid)).toEqual(valid)
      expect(validateNewWorktreeSource(malformed)).toBeNull()
    })
  }

  it('rejects an unrecognized kind', () => {
    expect(validateNewWorktreeSource({ kind: 'bogus' })).toBeNull()
  })

  it('rejects a non-object payload', () => {
    expect(validateNewWorktreeSource('nope')).toBeNull()
    expect(validateNewWorktreeSource(null)).toBeNull()
  })
})

describe('worktreeStore', () => {
  it('read() is null on an unparseable config, not an empty list', async () => {
    await writeFile(join(process.env.STEWARDX_CONFIG_DIR!, 'workspaces.json'), 'not json')

    expect(await worktreeStore().read()).toBeNull()
  })

  it('read() hands back the parsed list', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const list = await worktreeStore().read()

    expect(list?.map((workspace) => workspace.id)).toEqual(['w1'])
  })

  it('mutate() reports refused, distinct from failed, when apply declines', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const outcome = await worktreeStore().mutate(() => null)

    expect(outcome).toBe('refused')
  })

  it('mutate() reports written on a successful write', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const outcome = await worktreeStore().mutate((list) => [...list])

    expect(outcome).toBe('written')
  })

  it('mutate() reports failed, not refused, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARDX_CONFIG_DIR!, 'workspaces.json'), 'not json')

    const outcome = await worktreeStore().mutate((list) => [...list])

    expect(outcome).toBe('failed')
  })
})

describe('pushPayload', () => {
  it('arrayifies every set and passes the error list through, empty sets included', () => {
    const payload = pushPayload({
      creatingParentIDs: new Set(['p1']),
      renamingIDs: new Set(),
      archivingIDs: new Set(['a1', 'a2']),
      removingIDs: new Set(),
      errors: ['boom'],
    })

    expect(payload).toEqual({
      creatingParentIDs: ['p1'],
      renamingIDs: [],
      archivingIDs: ['a1', 'a2'],
      removingIDs: [],
      errors: ['boom'],
    })
  })
})

describe('queuedWorktreeGit', () => {
  it('serializes two overlapping calls on the shared gitQueue', async () => {
    const order: string[] = []
    let releaseFirst: (() => void) | null = null
    gitFns.addWorktree.mockImplementation(async () => {
      order.push('add:start')
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      order.push('add:end')
      return { ok: true }
    })
    gitFns.removeWorktree.mockImplementation(async () => {
      order.push('remove:start')
      order.push('remove:end')
      return { ok: true }
    })

    const git = queuedWorktreeGit()
    const first = git.addWorktree('branch', '/tmp/wt', '/tmp/repo', true)
    const second = git.removeWorktree('/tmp/wt2', '/tmp/repo', false)

    // Let every microtask that *can* run without the first call settling actually run.
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['add:start'])

    releaseFirst!()
    await first
    await second

    expect(order).toEqual(['add:start', 'add:end', 'remove:start', 'remove:end'])
  })
})

describe('the onBranchRenamed nudge', () => {
  it('refreshes the branch cache after a successful rename', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'old-name', path: join(home, 'repo-worktrees', 'old-name'), parentID: 'parent' },
    ])
    gitFns.currentBranch.mockResolvedValue('old-name')
    gitFns.renameBranch.mockResolvedValue({ ok: true })
    const refreshBranches = vi.fn(async () => {})

    registerWorktreeHandlers(fakeSessions(), refreshBranches, () => {})
    const rename = handlers.get('worktrees:rename')!
    await rename({}, 'child', 'new-name')

    expect(gitFns.renameBranch).toHaveBeenCalledWith('old-name', 'new-name', join(home, 'repo'))
    expect(refreshBranches).toHaveBeenCalledTimes(1)
  })

  it('does not nudge the branch cache when the rename itself fails', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'old-name', path: join(home, 'repo-worktrees', 'old-name'), parentID: 'parent' },
    ])
    gitFns.currentBranch.mockResolvedValue('old-name')
    gitFns.renameBranch.mockResolvedValue({ ok: false, message: 'A branch named "new-name" already exists.' })
    const refreshBranches = vi.fn(async () => {})

    registerWorktreeHandlers(fakeSessions(), refreshBranches, () => {})
    const rename = handlers.get('worktrees:rename')!
    await rename({}, 'child', 'new-name')

    expect(refreshBranches).not.toHaveBeenCalled()
  })
})

describe('the worktrees:state push', () => {
  it('broadcasts the round-tripped payload on every flows.onChange, mid-flight included', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'old-name', path: join(home, 'repo-worktrees', 'old-name'), parentID: 'parent' },
    ])
    gitFns.currentBranch.mockResolvedValue('old-name')
    gitFns.renameBranch.mockResolvedValue({ ok: true })
    const broadcast = vi.fn()

    registerWorktreeHandlers(fakeSessions(), async () => {}, broadcast)
    const rename = handlers.get('worktrees:rename')!
    await rename({}, 'child', 'new-name')

    const statePushes = broadcast.mock.calls.filter(([channel]) => channel === 'worktrees:state')
    // Once when the rename starts (the id enters `renamingIDs`), once when it ends.
    expect(statePushes.length).toBeGreaterThanOrEqual(2)
    expect(statePushes[0]?.[1]).toEqual({
      creatingParentIDs: [],
      renamingIDs: ['child'],
      archivingIDs: [],
      removingIDs: [],
      errors: [],
    })
    expect(statePushes.at(-1)?.[1]).toEqual({
      creatingParentIDs: [],
      renamingIDs: [],
      archivingIDs: [],
      removingIDs: [],
      errors: [],
    })
  })
})

describe('worktrees:create', () => {
  it('refuses a malformed source instead of forwarding it', async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const create = handlers.get('worktrees:create')!

    const refusal = await create({}, 'parent', { kind: 'blank' }, '')

    expect(refusal).toBe("Can't create a worktree: invalid request.")
    expect(gitFns.addWorktree).not.toHaveBeenCalled()
  })

  it('refuses an unknown parent id', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const create = handlers.get('worktrees:create')!

    expect(await create({}, 'nope', { kind: 'blank', name: 'ember' }, '')).toBe(
      "Can't create a worktree: unknown workspace.",
    )
  })

  it('refuses, rather than silently no-opping, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARDX_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const create = handlers.get('worktrees:create')!

    const refusal = await create({}, 'parent', { kind: 'blank', name: 'ember' }, '')

    expect(refusal).toContain('workspaces.json')
  })
})

describe('worktrees:quickCreate', () => {
  it('refuses an unknown parent id instead of doing nothing', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const quickCreate = handlers.get('worktrees:quickCreate')!

    expect(await quickCreate({}, 'nope')).toBe("Can't create a worktree: unknown workspace.")
  })

  it('refuses, rather than silently no-opping, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARDX_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const quickCreate = handlers.get('worktrees:quickCreate')!

    expect(await quickCreate({}, 'parent')).toContain('workspaces.json')
  })
})

describe('worktrees:rename — refusal paths', () => {
  it('refuses an unknown worktree id', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const rename = handlers.get('worktrees:rename')!

    expect(await rename({}, 'nope', 'new-name')).toBe("Can't rename the branch: unknown workspace.")
  })

  it('refuses, rather than silently no-opping, when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARDX_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const rename = handlers.get('worktrees:rename')!

    expect(await rename({}, 'child', 'new-name')).toContain('workspaces.json')
  })
})

describe('worktrees:usedNames', () => {
  it('includes an archived child for a non-git (plain) parent, not just its live ones', async () => {
    await writeWorkspaces([
      { id: 'parent', name: 'proj', path: join(home, 'proj') },
      { id: 'live', name: 'ember', path: join(home, 'proj'), parentID: 'parent', plainWorktree: true },
      {
        id: 'gone',
        name: 'cobalt',
        path: join(home, 'proj'),
        parentID: 'parent',
        plainWorktree: true,
        archivedAt: 1700000000000,
      },
    ])
    await mkdir(join(home, 'proj'), { recursive: true })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const usedNames = handlers.get('worktrees:usedNames')!

    const names = (await usedNames({}, 'parent')) as string[]

    expect([...names].sort()).toEqual(['cobalt', 'ember'])
  })

  it("includes a repo's local branches, not just its live worktree children", async () => {
    await writeWorkspaces([{ id: 'parent', name: 'repo', path: join(home, 'repo') }])
    await mkdir(join(home, 'repo', '.git'), { recursive: true })
    gitFns.existingBranchNames.mockResolvedValue(new Set(['cobalt']))
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const usedNames = handlers.get('worktrees:usedNames')!

    const names = (await usedNames({}, 'parent')) as string[]

    expect(names).toContain('cobalt')
  })

  it('is null, not [], for an unknown parent — an empty set would assert every name is free', async () => {
    await writeWorkspaces([])
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const usedNames = handlers.get('worktrees:usedNames')!

    expect(await usedNames({}, 'nope')).toBeNull()
  })

  it('is null, not [], when the config cannot be read', async () => {
    await writeFile(join(process.env.STEWARDX_CONFIG_DIR!, 'workspaces.json'), 'not json')
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const usedNames = handlers.get('worktrees:usedNames')!

    expect(await usedNames({}, 'parent')).toBeNull()
  })
})

describe('worktrees:existing', () => {
  it("resolves a workspace's stored ~ path with the running user's home, not a hardcoded root", async () => {
    const alreadyAdded = join(home, 'repo-worktrees', 'existing-child')
    const notYetAdded = join(home, 'repo-worktrees', 'other')
    await writeWorkspaces([
      { id: 'parent', name: 'repo', path: join(home, 'repo') },
      { id: 'child', name: 'existing-child', path: '~/repo-worktrees/existing-child', parentID: 'parent' },
    ])
    gitFns.existingWorktrees.mockResolvedValue({
      type: 'worktrees',
      worktrees: [
        { path: alreadyAdded, branch: 'existing-child' },
        { path: notYetAdded, branch: 'other' },
      ],
    })
    registerWorktreeHandlers(fakeSessions(), async () => {}, () => {})
    const existing = handlers.get('worktrees:existing')!

    const result = (await existing({}, 'parent')) as { type: string; worktrees: Array<{ path: string }> }

    expect(result.type).toBe('worktrees')
    expect(result.worktrees.map((worktree) => worktree.path)).toEqual([notYetAdded])
  })
})
