import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionManager } from '../../src/main/sessions.ts'
import type { BridgeProbe } from '../../src/main/gitWorktree.ts'

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, IpcHandler>() }))

// Same stand-in `ipc.test.ts` uses: `registerWorktreeHandlers` only registers closures at call
// time, so a minimal `ipcMain`/`BrowserWindow`/`dialog` is enough to capture and invoke them.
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
}))

// Only the two ("no real git" per the task brief) methods each test below drives are mocked;
// everything else `gitWorktree.ts` exports — the bridge-message builders, `existingWorktrees`,
// the `BridgeProbe` type — passes through untouched.
vi.mock('../../src/main/gitWorktree.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/gitWorktree.ts')>()
  return {
    ...actual,
    addWorktree: gitFns.addWorktree,
    removeWorktree: gitFns.removeWorktree,
    currentBranch: gitFns.currentBranch,
    renameBranch: gitFns.renameBranch,
  }
})

const { composeRemoteBridgeRefusal, pushPayload, queuedWorktreeGit, worktreeStore, registerWorktreeHandlers } =
  await import('../../src/main/worktrees.ts')

let home: string
let originalHome: string | undefined
let originalConfigDir: string | undefined

beforeEach(async () => {
  handlers.clear()
  gitFns.addWorktree.mockReset()
  gitFns.removeWorktree.mockReset()
  gitFns.currentBranch.mockReset()
  gitFns.renameBranch.mockReset()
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
  function fakeSessions(): SessionManager {
    return { evictWorkspace: () => {}, write: () => {} } as unknown as SessionManager
  }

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
