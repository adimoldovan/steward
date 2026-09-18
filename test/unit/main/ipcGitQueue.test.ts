import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitWriteOutcome } from '../../../src/shared/gitNetwork.ts'

/**
 * Proves `ipc.ts`'s write and network handlers actually go through `gitQueue`, not merely that
 * `GitQueue` itself serialises (that's `git.test.ts`'s job). `gitWrite.ts` and `gitNetwork.ts` are
 * both mocked so this is deterministic and fast — no real `.git/index.lock` race to hope for, and
 * no real fetch/pull/push to wait on.
 */

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

const { handlers, tracking } = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  tracking: { active: 0, maxActive: 0, order: [] as string[] },
}))

vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: () => {} },
  dialog: { showMessageBox: () => Promise.resolve({ response: 1 }) },
}))

function trackedWrite(label: string): Promise<GitWriteOutcome> {
  tracking.active += 1
  tracking.maxActive = Math.max(tracking.maxActive, tracking.active)
  return new Promise((resolve) => {
    setTimeout(() => {
      tracking.active -= 1
      tracking.order.push(label)
      resolve({ ok: true })
    }, 20)
  })
}

vi.mock('../../../src/main/gitWrite.ts', () => ({
  stage: (path: string) => trackedWrite(`stage:${path}`),
  unstage: (path: string) => trackedWrite(`unstage:${path}`),
  discard: (status: { path: string }) => trackedWrite(`discard:${status.path}`),
}))

vi.mock('../../../src/main/gitNetwork.ts', () => ({
  fetchBranch: () => trackedWrite('fetch'),
  pullBranch: () => trackedWrite('pull'),
  pushBranch: () => trackedWrite('push'),
}))

const { registerHandlers } = await import('../../../src/main/ipc.ts')

let home: string
let stewardDir: string
let stewardxDir: string
let originalHome: string | undefined

function git(args: string[], cwd: string): void {
  execFileSync('/usr/bin/git', args, { cwd })
}

async function makeRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  git(['init', '-q'], dir)
  git(['config', 'user.email', 'test@example.com'], dir)
  git(['config', 'user.name', 'Test'], dir)
  await writeFile(join(dir, 'tracked.txt'), 'baseline\n')
  git(['add', '-A'], dir)
  git(['commit', '-qm', 'init'], dir)
}

async function writeWorkspaces(workspaces: Array<{ id: string; name: string; path: string }>): Promise<void> {
  await writeFile(join(stewardxDir, 'workspaces.json'), JSON.stringify({ workspaces }))
}

beforeEach(async () => {
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'stewardx-ipc-queue-home-'))
  stewardDir = join(home, 'steward-config')
  stewardxDir = join(home, 'stewardx-config')
  await mkdir(stewardDir, { recursive: true })
  await mkdir(stewardxDir, { recursive: true })
  process.env.HOME = home
  process.env.STEWARDX_STEWARD_CONFIG_DIR = stewardDir
  process.env.STEWARDX_CONFIG_DIR = stewardxDir
  handlers.clear()
  tracking.active = 0
  tracking.maxActive = 0
  tracking.order = []
  registerHandlers()
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

describe('git:stage / git:unstage / git:discard / git:fetch / git:pull / git:push go through gitQueue', () => {
  it('never overlaps concurrent writes and network commands', async () => {
    const repo = join(home, 'repo')
    await makeRepo(repo)
    await writeWorkspaces([{ id: 'w1', name: 'repo', path: repo }])

    // MUTATION: replacing `gitQueue.run(() => stage(path, repo))` with `stage(path, repo)` (and the
    // same for unstage/discard/fetch/pull/push) in ipc.ts leaves `tracking.maxActive` above 1.
    // Arrival order into the queue isn't asserted here — each handler's own `resolveRepoRoot`
    // prelude (a config read plus a `rev-parse` spawn) resolves at its own pace, so which of six
    // concurrent calls enqueues first is not deterministic; FIFO ordering of what *is* enqueued is
    // `GitQueue`'s own unit test's job.
    await Promise.all([
      handlers.get('git:stage')!({}, 'w1', 'a.txt'),
      handlers.get('git:unstage')!({}, 'w1', 'b.txt'),
      handlers.get('git:discard')!(
        {},
        'w1',
        { kind: 'modified', path: 'c.txt', originalPath: null, pathIsValid: true },
        false,
      ),
      handlers.get('git:fetch')!({}, 'w1'),
      handlers.get('git:pull')!({}, 'w1'),
      handlers.get('git:push')!({}, 'w1'),
    ])

    expect(tracking.maxActive).toBe(1)
    expect(tracking.order.sort()).toEqual(['discard:c.txt', 'fetch', 'pull', 'push', 'stage:a.txt', 'unstage:b.txt'])
  })
})
