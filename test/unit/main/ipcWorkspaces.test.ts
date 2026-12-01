import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toReferenceDate } from '../../../src/shared/configFile.ts'
import type { MutateOutcome } from '../../../src/shared/workspaceMutate.ts'
import type { PtyLike, SpawnPty } from '../../../src/main/pty.ts'

/**
 * `workspaces:mutate` and the `config:changed` broadcast, split out of `ipc.test.ts` (as
 * `ipcGitQueue.test.ts` split out the git-queue cases) because each test here needs its own fresh
 * `configStore.ts` module: that module keeps `onConfigChanged`'s listeners in a module-level `Set`,
 * and `registerHandlers()` subscribes to it once per call — so tests sharing one module instance
 * across `beforeEach` calls would accumulate listeners and over-count broadcasts.
 */

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown
interface FakeWindow {
  isDestroyed: () => boolean
  webContents: { send: ReturnType<typeof vi.fn> }
}

const { handlers, windows, dialog } = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  windows: [] as FakeWindow[],
  dialog: { showMessageBox: vi.fn() },
}))

vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => windows },
  shell: { showItemInFolder: () => {} },
  dialog,
}))

/** A no-op fake, same shape as `sessions.test.ts`'s: eviction tests only need `kill()` observed. */
class FakePty implements PtyLike {
  killed = false
  private exit: ((event: { exitCode: number }) => void) | null = null
  constructor(readonly pid: number) {}
  onData(): void {}
  onExit(cb: (event: { exitCode: number }) => void): void {
    this.exit = cb
  }
  /** Deliver a natural exit. */
  finish(exitCode = 0): void {
    this.exit?.({ exitCode })
  }
  write(): void {}
  writeBinary(): void {}
  resize(): void {}
  kill(): void {
    this.killed = true
  }
}

let recordedPtys: FakePty[]
/** Each spawn's argv, in the order of `recordedPtys`. */
let recordedArgs: string[][]
function fakeSpawn(): SpawnPty {
  return (_file, args) => {
    const pty = new FakePty(1000 + recordedPtys.length)
    recordedPtys.push(pty)
    recordedArgs.push(args)
    return pty
  }
}

let home: string
let configDir: string
let originalHome: string | undefined

beforeEach(async () => {
  vi.resetModules()
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'steward-ipc-workspaces-home-'))
  configDir = join(home, 'config')
  await mkdir(configDir, { recursive: true })
  process.env.HOME = home
  process.env.STEWARD_CONFIG_DIR = configDir
  handlers.clear()
  windows.length = 0
  dialog.showMessageBox.mockReset()
  dialog.showMessageBox.mockResolvedValue({ response: 1 })
  recordedPtys = []
  recordedArgs = []
  const { registerHandlers } = await import('../../../src/main/ipc.ts')
  // A fake spawn throughout this file, not just the eviction describe block: `defaultSpawn` would
  // otherwise spawn a real pty the moment any test opened a terminal.
  registerHandlers(fakeSpawn())
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARD_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

function workspacesFile(): string {
  return join(configDir, 'workspaces.json')
}

async function writeWorkspacesFile(workspaces: unknown[]): Promise<void> {
  await writeFile(workspacesFile(), JSON.stringify({ workspaces }, null, 2))
}

function readWorkspacesFile(): Promise<string> {
  return readFile(workspacesFile(), 'utf8')
}

function mutate(payload: unknown): Promise<MutateOutcome> {
  return handlers.get('workspaces:mutate')!({}, payload) as Promise<MutateOutcome>
}

function removeWorkspace(id: unknown): Promise<MutateOutcome> {
  return handlers.get('workspaces:remove')!({}, id) as Promise<MutateOutcome>
}

function openWorkspace(id: string): Promise<void> {
  return handlers.get('terminals:open')!({}, id) as Promise<void>
}

function fakeWindow(): FakeWindow {
  return { isDestroyed: () => false, webContents: { send: vi.fn() } }
}

describe('workspaces:mutate', () => {
  it('applies the mutation and writes the result to disk', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])

    const outcome = await mutate({ op: 'rename', id: 'a', name: 'Renamed' })

    expect(outcome).toEqual({ outcome: 'written' })
    const onDisk = JSON.parse(await readWorkspacesFile()) as { workspaces: unknown[] }
    expect(onDisk.workspaces).toEqual([{ id: 'a', name: 'Renamed', path: '/a' }])
  })

  it('writes nothing at all for a mutation that returns null (a refusal)', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])
    const before = await readWorkspacesFile()

    const outcome = await mutate({ op: 'rename', id: 'missing-id', name: 'x' })

    expect(outcome).toEqual({ outcome: 'refused' })
    expect(await readWorkspacesFile()).toBe(before)
  })

  it('fails with the parse error on a malformed file, leaving the bytes unchanged', async () => {
    await writeFile(workspacesFile(), '{ not json')
    const before = await readWorkspacesFile()

    const outcome = await mutate({ op: 'rename', id: 'a', name: 'x' })

    expect(outcome.outcome).toBe('failed')
    expect(outcome.outcome === 'failed' && outcome.error).toContain('Could not parse')
    expect(await readWorkspacesFile()).toBe(before)
  })

  // Both mutations read before either writes, so an unserialised handler writes the first result
  // and then overwrites it with the second, losing one rename with nothing to report it.
  it('does not lose an update when two mutations overlap', async () => {
    await writeWorkspacesFile([
      { id: 'a', name: 'Alpha', path: '/a' },
      { id: 'b', name: 'Beta', path: '/b' },
    ])

    await Promise.all([mutate({ op: 'rename', id: 'a', name: 'A2' }), mutate({ op: 'rename', id: 'b', name: 'B2' })])

    const onDisk = JSON.parse(await readWorkspacesFile()) as { workspaces: Array<{ name: string }> }
    expect(onDisk.workspaces.map((w) => w.name)).toEqual(['A2', 'B2'])
  })

  it.each([
    ['an op outside the union', { op: 'obliterate', id: 'a' }],
    ['a payload missing a required field', { op: 'rename', id: 'a' }],
  ])('fails on %s, rather than throwing into the IPC layer', async (_label, payload) => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])

    const outcome = await mutate(payload)

    expect(outcome.outcome).toBe('failed')
  })

  it('stores archivedAt as a reference-date number, matching toReferenceDate exactly', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])
    const fixedMillis = Date.parse('2024-06-01T12:00:00.000Z')
    vi.spyOn(Date, 'now').mockReturnValue(fixedMillis)

    const outcome = await mutate({ op: 'archive', id: 'a' })

    expect(outcome).toEqual({ outcome: 'written' })
    const onDisk = JSON.parse(await readWorkspacesFile()) as { workspaces: Array<{ archivedAt: number }> }
    expect(onDisk.workspaces[0]?.archivedAt).toBe(toReferenceDate(fixedMillis))
  })
})

// f-243: a `setWorkspaceSettings` write must not leave a session running under
// the command line its old `remoteCommand`/`claudeCommand` resolved to.
describe('session eviction after setWorkspaceSettings', () => {
  // MUTATION: evicting only `mutation.id`, or nothing at all, leaves ptys alive here, so the
  // second open stays a no-op and this stays at 4.
  it('evicts every changed id, not only the mutation\'s own id', async () => {
    const parentPath = join(home, 'a')
    const childPath = join(home, 'a', 'a1')
    await mkdir(childPath, { recursive: true })
    await writeWorkspacesFile([
      { id: 'a', name: 'Alpha', path: parentPath, remoteCommand: 'orb -m old' },
      { id: 'a1', name: 'Child', path: childPath, parentID: 'a', remoteCommand: null },
    ])
    await openWorkspace('a')
    await openWorkspace('a1')
    expect(recordedPtys).toHaveLength(4)

    const outcome = await mutate({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m new', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })
    expect(outcome).toEqual({ outcome: 'written' })
    expect(recordedPtys.every((pty) => pty.killed)).toBe(true)

    // Both evicted sessions rebuild fresh, so both spawn again — a stale one would stay a no-op.
    await openWorkspace('a')
    await openWorkspace('a1')
    expect(recordedPtys).toHaveLength(8)
  })

  // `changedIDs` lists the target when `claudeCommand` alone changes,
  // even though the resolved remote command does not — through the full IPC path, not only the
  // shared-mutation unit tests (`test/shared/workspaceMutations.test.ts`).
  it('evicts the session for a claudeCommand-only change, with the remote command untouched', async () => {
    const path = join(home, 'a')
    await mkdir(path, { recursive: true })
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path, remoteCommand: null }])
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(2)

    const outcome = await mutate({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: 'claude --model opus', remoteCommand: null, archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })
    expect(outcome).toEqual({ outcome: 'written' })
    expect(recordedPtys.every((pty) => pty.killed)).toBe(true)

    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(4)
  })

  // A marker left by the old line would hand the new one `--continue` against a store with
  // nothing in it — a VM's, after a local `sv claude`, or the reverse.
  it('forgets a launch whose command line changed, and keeps one whose line did not', async () => {
    const path = join(home, 'a')
    await mkdir(path, { recursive: true })
    await writeWorkspacesFile([
      { id: 'a', name: 'Alpha', path, remoteCommand: null },
      { id: 'b', name: 'Beta', path, remoteCommand: null },
    ])
    const marker = (id: string): string => join(configDir, 'claude-sessions', id, 'launched')
    for (const id of ['a', 'b']) {
      await mkdir(join(configDir, 'claude-sessions', id), { recursive: true })
      await writeFile(marker(id), '')
    }

    await mutate({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m dev-vm', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })

    await expect(readFile(marker('a'))).rejects.toThrow()
    await expect(readFile(marker('b'), 'utf8')).resolves.toBe('')
  })

  it('evicts nothing for a mutation that never sets changedIDs', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: join(home, 'a') }])
    await mkdir(join(home, 'a'), { recursive: true })
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(2)

    await mutate({ op: 'rename', id: 'a', name: 'Renamed' })

    expect(recordedPtys.every((pty) => !pty.killed)).toBe(true)
    // Still open: a second open is a no-op, so no new ptys are spawned.
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(2)
  })

  // Evicting the *foreground* workspace with nobody reopening it leaves both visible panes blank
  // and mute (`killPane`'s generation bump suppresses `terminals:exit`, and the dropped `Session`
  // record makes `restart()` return false) until the reader clicks away and back.
  it('reopens the foreground workspace immediately, rather than leaving it dead until a click away and back', async () => {
    const path = join(home, 'a')
    await mkdir(path, { recursive: true })
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path, remoteCommand: null }])
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(2)
    handlers.get('terminals:setForeground')!({}, 'a')

    const outcome = await mutate({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m dev-vm', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })

    expect(outcome).toEqual({ outcome: 'written' })
    // The old pair died in the eviction; a fresh pair spawned right away, with no second
    // `openWorkspace('a')` call from this test — that is the "immediately" this test is about.
    expect(recordedPtys).toHaveLength(4)
    expect(recordedPtys.slice(0, 2).every((pty) => pty.killed)).toBe(true)
    expect(recordedPtys.slice(2).every((pty) => pty.killed)).toBe(false)
  })

  it('does not reopen a background workspace it evicted — only the foreground one', async () => {
    const path = join(home, 'a')
    await mkdir(path, { recursive: true })
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path, remoteCommand: null }])
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(2)
    handlers.get('terminals:setForeground')!({}, 'somewhere-else')

    await mutate({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m dev-vm', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })

    expect(recordedPtys.every((pty) => pty.killed)).toBe(true)
    // No third/fourth pty: nobody reopened it on the evicted workspace's behalf.
    expect(recordedPtys).toHaveLength(2)
  })

  // `changedIDs` must not survive onto the `failed` branch (`configStore.ts`'s
  // `mutateWorkspacesDetailed`): a write that never reached disk must evict no session.
  it('evicts nothing when the write itself fails, even though the mutation would have changed ids', async () => {
    const path = join(home, 'a')
    await mkdir(path, { recursive: true })
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path, remoteCommand: null }])
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(2)

    // A read-only config dir: the initial read (inside `mutateWorkspacesDetailed`) still succeeds,
    // but `atomicWriteWorkspacesFile`'s temp file can't be created — a `written.ok === false`, not
    // the earlier `current.ok === false` the malformed-file tests above already cover.
    await chmod(configDir, 0o555)
    const outcome = await mutate({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: null, remoteCommand: 'orb -m dev-vm', archiveCommand: null, ghCommand: null, browserURL: null, autoPullOnActivate: true, issuesEnabled: true, issueSource: 'github', fizzyBoardID: null, pullRequestsFilter: 'mine' },
    })
    await chmod(configDir, 0o755)

    expect(outcome.outcome).toBe('failed')
    expect(recordedPtys.every((pty) => !pty.killed)).toBe(true)
  })
})

describe('Set to Idle and the idle sweep', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  async function writeTwoWorkspaces(extra: Record<string, unknown> = {}): Promise<void> {
    await mkdir(join(home, 'a'))
    await mkdir(join(home, 'b'))
    await writeFile(
      workspacesFile(),
      JSON.stringify({
        ...extra,
        workspaces: [
          { id: 'a', name: 'Alpha', path: join(home, 'a') },
          { id: 'b', name: 'Beta', path: join(home, 'b') },
        ],
      }),
    )
  }

  it('terminals:stop kills both panes, and the next terminals:open respawns them', async () => {
    await writeTwoWorkspaces()
    await openWorkspace('a')

    handlers.get('terminals:stop')!({}, 'a')
    expect(recordedPtys.map((pty) => pty.killed)).toEqual([true, true])
    expect(await handlers.get('terminals:state')!({})).toEqual({ running: [], attention: [], working: [], done: [], messages: {} })

    await openWorkspace('a')
    expect(recordedPtys.map((pty) => pty.killed)).toEqual([true, true, false, false])
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(4)
  })

  it('sweeps a background workspace once a config change enables the policy, and spares the foreground one', async () => {
    await writeTwoWorkspaces({ idleEviction: { enabled: true, foregroundIdleMinutes: 0, outputQuietMinutes: 0 } })
    await openWorkspace('a')
    await openWorkspace('b')
    handlers.get('terminals:setForeground')!({}, 'b')
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })

    // Registration read the config before the file existed; this write is what re-reads it.
    expect((await mutate({ op: 'rename', id: 'b', name: 'Beta 2' })).outcome).toBe('written')
    for (let attempt = 0; attempt < 100 && !recordedPtys[0]!.killed; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      vi.advanceTimersByTime(30_000)
    }

    expect(recordedPtys.map((pty) => pty.killed)).toEqual([true, true, false, false])
  })
})

describe('config:changed broadcast', () => {
  it('sends config:changed to every open, non-destroyed window after a successful mutation', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])
    const open = fakeWindow()
    const destroyed: FakeWindow = { isDestroyed: () => true, webContents: { send: vi.fn() } }
    windows.push(open, destroyed)

    await mutate({ op: 'rename', id: 'a', name: 'Renamed' })

    expect(open.webContents.send).toHaveBeenCalledWith('config:changed')
    expect(destroyed.webContents.send).not.toHaveBeenCalled()
  })

  it.each([
    ['refused', JSON.stringify({ workspaces: [{ id: 'a', name: 'Alpha', path: '/a' }] }, null, 2), 'missing-id'],
    ['failed', '{ not json', 'a'],
  ])('does not broadcast after a %s mutation', async (_outcome, file, id) => {
    await writeFile(workspacesFile(), file)
    const open = fakeWindow()
    windows.push(open)

    await mutate({ op: 'rename', id, name: 'x' })

    expect(open.webContents.send).not.toHaveBeenCalled()
  })

  it('subscribes to onConfigChanged exactly once: two mutations do not produce four broadcasts', async () => {
    await writeWorkspacesFile([
      { id: 'a', name: 'Alpha', path: '/a' },
      { id: 'b', name: 'Beta', path: '/b' },
    ])
    const open = fakeWindow()
    windows.push(open)

    await mutate({ op: 'rename', id: 'a', name: 'A2' })
    await mutate({ op: 'rename', id: 'b', name: 'B2' })

    expect(open.webContents.send).toHaveBeenCalledTimes(2)
  })

  // The broadcast belongs to the writer, not to the mutate handler — a broadcast wired at a
  // call site leaves every future writer silently stale. Every writer now reaches the file through
  // the mutate handler, so no runtime case can tell the two placements apart; this reads the source
  // instead, and reddens the moment the notification moves out to a caller.
  it('notifies from the writer itself, not from a call site', async () => {
    const source = await readFile(join(import.meta.dirname, '..', '..', '..', 'src', 'main', 'configStore.ts'), 'utf8')
    const writer = source.slice(source.indexOf('async function atomicWriteWorkspacesFile('))
    const body = writer.slice(0, writer.indexOf('\n}\n'))
    // A statement of its own, not the substring: commenting the call out or burying it in the
    // `catch` would leave the text in place and the notification dead.
    expect(body).toMatch(/^\s*(await\s+)?notifyConfigChanged\(\)/m)
    // And on the success path: the failure path returns before it.
    expect(body.indexOf('notifyConfigChanged()')).toBeGreaterThan(body.indexOf('return { ok: false'))
  })
})

// One channel confirms and removes, so the list is read once and the cascade cannot grow
// between the prompt and the write.
describe('workspaces:remove', () => {
  async function writeFamily(): Promise<void> {
    for (const dir of ['a', 'a1', 'b']) await mkdir(join(home, dir), { recursive: true })
    await writeWorkspacesFile([
      { id: 'a', name: 'Alpha', path: join(home, 'a') },
      { id: 'a1', name: 'fix', path: join(home, 'a1'), parentID: 'a' },
      { id: 'b', name: 'Beta', path: join(home, 'b') },
    ])
  }

  async function remainingIDs(): Promise<string[]> {
    const written = JSON.parse(await readWorkspacesFile()) as { workspaces: Array<{ id: string }> }
    return written.workspaces.map((workspace) => workspace.id)
  }

  it('shows the box built from the list on disk, and removes nothing on Cancel', async () => {
    await writeFamily()

    await expect(removeWorkspace('a')).resolves.toEqual({ outcome: 'refused' })

    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    const call = dialog.showMessageBox.mock.calls[0]!
    const options = call[call.length - 1] as { message: string; buttons: string[] }
    expect(options.message).toBe('Remove workspace “Alpha” and its worktree from Steward?')
    expect(options.buttons).toEqual(['Remove', 'Cancel'])
    expect(await remainingIDs()).toEqual(['a', 'a1', 'b'])
  })

  it('removes the whole cascade on Remove, and tells the renderer to drop its buffers', async () => {
    await writeFamily()
    const { SessionManager } = await import('../../../src/main/sessions.ts')
    const forgetSeed = vi.spyOn(SessionManager.prototype, 'forgetSeed')
    const open = fakeWindow()
    windows.push(open)
    dialog.showMessageBox.mockResolvedValue({ response: 0 })

    await expect(removeWorkspace('a')).resolves.toEqual({ outcome: 'written' })

    expect(await remainingIDs()).toEqual(['b'])
    expect(open.webContents.send.mock.calls.filter(([channel]) => channel === 'workspaces:evicted')).toEqual([
      ['workspaces:evicted', 'a'],
      ['workspaces:evicted', 'a1'],
    ])
    expect(forgetSeed.mock.calls).toEqual([['a'], ['a1']])
  })

  // The failure the two-channel version had: a worktree created while the prompt was open joined the
  // cascade unasked, with its buffers never checked and its name never in the sentence.
  it('refuses to write when a worktree joined the cascade while the prompt was open', async () => {
    await writeFamily()
    await mkdir(join(home, 'a2'), { recursive: true })
    dialog.showMessageBox.mockImplementation(async () => {
      await writeWorkspacesFile([
        { id: 'a', name: 'Alpha', path: join(home, 'a') },
        { id: 'a1', name: 'fix', path: join(home, 'a1'), parentID: 'a' },
        { id: 'a2', name: 'late', path: join(home, 'a2'), parentID: 'a' },
        { id: 'b', name: 'Beta', path: join(home, 'b') },
      ])
      return { response: 0 }
    })

    const outcome = await removeWorkspace('a')

    expect(outcome.outcome).toBe('failed')
    expect(outcome).toHaveProperty('error', expect.stringContaining('changed while the confirmation was open'))
    expect(await remainingIDs()).toEqual(['a', 'a1', 'a2', 'b'])
  })

  it('answers refused without asking when the id is not a string, or is not in the list', async () => {
    await writeFamily()
    dialog.showMessageBox.mockResolvedValue({ response: 0 })

    await expect(removeWorkspace(42)).resolves.toEqual({ outcome: 'refused' })
    await expect(removeWorkspace('gone')).resolves.toEqual({ outcome: 'refused' })

    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(await remainingIDs()).toEqual(['a', 'a1', 'b'])
  })

  it('fails without asking when the config cannot be read', async () => {
    await writeFile(workspacesFile(), '{ not json')
    dialog.showMessageBox.mockResolvedValue({ response: 0 })

    expect((await removeWorkspace('a')).outcome).toBe('failed')
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  // Two prompts about the same buffers must never stand open together.
  it('answers refused, and asks nothing, while another removal prompt is open', async () => {
    await writeFamily()
    let answer: (value: { response: number }) => void = () => {}
    dialog.showMessageBox.mockImplementation(() => new Promise((resolve) => (answer = resolve)))

    const first = removeWorkspace('a')
    await vi.waitFor(() => expect(dialog.showMessageBox).toHaveBeenCalledTimes(1))
    await expect(removeWorkspace('b')).resolves.toEqual({ outcome: 'refused' })
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)

    answer({ response: 1 })
    await expect(first).resolves.toEqual({ outcome: 'refused' })
  })
})

// A removed workspace, and every worktree the removal cascaded to, leaves nothing running.
describe('removal', () => {
  async function writeFamily(): Promise<void> {
    for (const dir of ['a', 'a1', 'b']) await mkdir(join(home, dir))
    await writeWorkspacesFile([
      { id: 'a', name: 'Alpha', path: join(home, 'a') },
      { id: 'a1', name: 'fix', path: join(home, 'a1'), parentID: 'a' },
      { id: 'b', name: 'Beta', path: join(home, 'b') },
    ])
  }

  async function seedSidecar(id: string): Promise<string> {
    const dir = join(configDir, 'claude-sessions', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'live-session'), 'session-id')
    return dir
  }

  async function exists(path: string): Promise<boolean> {
    return readFile(join(path, 'live-session')).then(
      () => true,
      () => false,
    )
  }

  it('stops and evicts the workspace and its worktree, drops their layout and Claude spaces, and spares the rest', async () => {
    await writeFamily()
    for (const id of ['a', 'a1', 'b']) await openWorkspace(id)
    const [spaceA, spaceA1, spaceB] = [await seedSidecar('a'), await seedSidecar('a1'), await seedSidecar('b')]
    handlers.get('uiState:setColumnRatios')!({}, 'a1', { tree: 0.3, viewer: 0.5 })
    handlers.get('uiState:setColumnRatios')!({}, 'b', { tree: 0.3, viewer: 0.5 })
    dialog.showMessageBox.mockResolvedValue({ response: 0 })

    expect(await removeWorkspace('a')).toEqual({ outcome: 'written' })

    expect(recordedPtys.map((pty) => pty.killed)).toEqual([true, true, true, true, false, false])
    expect(await handlers.get('terminals:state')!({})).toEqual({ running: ['b'], attention: [], working: [], done: [], messages: {} })
    expect([await exists(spaceA), await exists(spaceA1), await exists(spaceB)]).toEqual([false, false, true])
    expect(await handlers.get('uiState:columnRatios')!({}, 'a1')).toBeNull()
    expect(await handlers.get('uiState:columnRatios')!({}, 'b')).not.toBeNull()
    // Evicted, not stopped: a stopped record would restart its pane.
    const { sessionKey } = await import('../../../src/shared/session.ts')
    expect(await handlers.get('terminals:restart')!({}, sessionKey('a1', 'shell'))).toBe(false)
    expect(recordedPtys).toHaveLength(6)
  })

  it('evicts nothing when the write fails', async () => {
    await writeFamily()
    await openWorkspace('a')
    const space = await seedSidecar('a')

    dialog.showMessageBox.mockResolvedValue({ response: 0 })
    await chmod(configDir, 0o555)
    const outcome = await removeWorkspace('a')
    await chmod(configDir, 0o755)

    expect(outcome.outcome).toBe('failed')
    expect(recordedPtys.every((pty) => !pty.killed)).toBe(true)
    expect(await exists(space)).toBe(true)
  })

  it('asks the ready renderer for the buffers of exactly the cascaded ids, and shows the unsaved prompt', async () => {
    await writeFamily()
    const asked: unknown[] = []
    const contents = {
      isDestroyed: () => false,
      once: () => {},
      removeListener: () => {},
      send: vi.fn((channel: string, id: string, arg: unknown) => {
        if (channel !== 'lifecycle:dirtyDocuments') return
        asked.push(arg)
        handlers.get('lifecycle:reply')!({ sender: contents }, id, [{ path: join(home, 'a1', 'x.md'), name: 'x.md', workspaceID: 'a1' }])
      }),
    }
    windows.push({ isDestroyed: () => false, webContents: contents })
    handlers.get('lifecycle:ready')!({ sender: contents })
    dialog.showMessageBox.mockResolvedValue({ response: 1 })

    await expect(removeWorkspace('a')).resolves.toEqual({ outcome: 'refused' })

    expect(asked).toEqual([['a', 'a1']])
    const call = dialog.showMessageBox.mock.calls[0]!
    expect((call[call.length - 1] as { message: string }).message).toBe('Do you want to save the changes you made to x.md?')
  })
})

describe('workspace commands', () => {
  const build = { name: 'build', command: 'make build', shortcut: null }

  function runCommand(workspaceID: unknown, name: unknown): Promise<unknown> {
    return Promise.resolve(handlers.get('terminals:runCommand')!({}, workspaceID, name))
  }

  it('runs the text the config holds, opening the session first', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: home, commands: [build] }])

    expect(await runCommand('a', 'build')).toBe('running')

    expect(recordedPtys).toHaveLength(3)
    expect(recordedArgs[2]!.at(-1)).toBe(`( cd '${home}' && make build )`)
  })

  it.each([
    { name: 'an unknown workspace', id: 'zzz', command: 'build' },
    { name: 'an unknown command', id: 'a', command: 'nope' },
    { name: 'a payload that is not a string', id: 'a', command: 7 },
  ])('runs nothing for $name', async ({ id, command }) => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: home, commands: [build] }])

    expect(await runCommand(id, command)).toBe('idle')
    expect(recordedPtys).toHaveLength(0)
  })

  // MUTATION: the `terminals:open` fast path testing `isRunning` leaves this red.
  it('terminals:open respawns dead claude and shell panes while a command still runs', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: home, commands: [build] }])
    await runCommand('a', 'build')
    recordedPtys[0]!.finish()
    recordedPtys[1]!.finish()

    await openWorkspace('a')

    expect(recordedPtys).toHaveLength(5)
    expect(recordedPtys[2]!.killed).toBe(false)
  })

  // MUTATION: calling `sessions.open` on every run leaves this red.
  it('runs a command on a stopped session without respawning claude and the shell', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: home, commands: [build] }])
    await openWorkspace('a')
    handlers.get('terminals:stop')!({}, 'a')

    await runCommand('a', 'build')

    expect(recordedPtys).toHaveLength(3)
  })

  it('runs nothing while the config does not parse', async () => {
    await writeFile(workspacesFile(), '{ not json')

    expect(await runCommand('a', 'build')).toBe('idle')
    expect(recordedPtys).toHaveLength(0)
  })

  // MUTATION: restarting a command pane through `sessions.restart` with the text it ran last leaves this red.
  it('a ⏎ restart of a finished command runs its edited text', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: home, commands: [build] }])
    await runCommand('a', 'build')
    handlers.get('terminals:stop')!({}, 'a')
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: home, commands: [{ ...build, command: 'make all' }] }])

    expect(await handlers.get('terminals:restart')!({}, 'a\u0000cmd:build')).toBe(true)

    expect(recordedArgs.at(-1)!.at(-1)).toBe(`( cd '${home}' && make all )`)
  })

  it('a config change kills a running command that it removed', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: home, commands: [build] }])
    await runCommand('a', 'build')

    expect((await mutate({ op: 'setCommands', id: 'a', commands: [] })).outcome).toBe('written')

    await vi.waitFor(() => expect(recordedPtys[2]!.killed).toBe(true))
    expect(recordedPtys[0]!.killed).toBe(false)
  })
})
