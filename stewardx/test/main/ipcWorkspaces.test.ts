import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toReferenceDate } from '../../src/shared/configFile.ts'
import type { MutateOutcome } from '../../src/shared/workspaceMutate.ts'
import type { PtyLike, SpawnPty } from '../../src/main/pty.ts'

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
  constructor(readonly pid: number) {}
  onData(): void {}
  onExit(): void {}
  write(): void {}
  writeBinary(): void {}
  resize(): void {}
  kill(): void {
    this.killed = true
  }
}

let recordedPtys: FakePty[]
function fakeSpawn(): SpawnPty {
  return () => {
    const pty = new FakePty(1000 + recordedPtys.length)
    recordedPtys.push(pty)
    return pty
  }
}

let home: string
let stewardDir: string
let stewardxDir: string
let originalHome: string | undefined

beforeEach(async () => {
  vi.resetModules()
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'stewardx-ipc-workspaces-home-'))
  stewardDir = join(home, 'steward-config')
  stewardxDir = join(home, 'stewardx-config')
  await mkdir(stewardDir, { recursive: true })
  await mkdir(stewardxDir, { recursive: true })
  process.env.HOME = home
  process.env.STEWARDX_STEWARD_CONFIG_DIR = stewardDir
  process.env.STEWARDX_CONFIG_DIR = stewardxDir
  handlers.clear()
  windows.length = 0
  dialog.showMessageBox.mockReset()
  dialog.showMessageBox.mockResolvedValue({ response: 1 })
  recordedPtys = []
  const { registerHandlers } = await import('../../src/main/ipc.ts')
  // A fake spawn throughout this file, not just the eviction describe block: `defaultSpawn` would
  // otherwise spawn a real pty the moment any test opened a terminal.
  registerHandlers(fakeSpawn())
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

function workspacesFile(): string {
  return join(stewardxDir, 'workspaces.json')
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

function confirmRemove(id: unknown): Promise<boolean> {
  return handlers.get('workspaces:confirmRemove')!({}, id) as Promise<boolean>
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

  it('fails on an op outside the union, rather than throwing into the IPC layer', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])

    const outcome = await mutate({ op: 'obliterate', id: 'a' })

    expect(outcome.outcome).toBe('failed')
  })

  it('fails on a payload missing a required field, rather than throwing', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])

    const outcome = await mutate({ op: 'rename', id: 'a' })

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

// Task 7b brief §2, f-243: a `setWorkspaceSettings` write must not leave a session running under
// the command line its old `remoteCommand`/`claudeCommand` resolved to.
describe('session eviction after setWorkspaceSettings', () => {
  // MUTATION 1: evicting only `mutation.id` (dropping the loop over `changedIDs`) leaves the
  // child's ptys alive here, so its second open stays a no-op and this stays at 4.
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
      settings: { claudeCommand: null, remoteCommand: 'orb -m new' },
    })
    expect(outcome).toEqual({ outcome: 'written' })
    expect(recordedPtys.every((pty) => pty.killed)).toBe(true)

    // Both evicted sessions rebuild fresh, so both spawn again — a stale one would stay a no-op.
    await openWorkspace('a')
    await openWorkspace('a1')
    expect(recordedPtys).toHaveLength(8)
  })

  // MUTATION 2: making the eviction call a no-op entirely (writing the config but never calling
  // `sessions.evictWorkspace`) leaves the old ptys alive and unkilled, so the reopen below is a
  // no-op too and this stays at 2.
  //
  // `changedIDs` (`setWorkspaceSettings`) tracks the *resolved remote command*, not `claudeCommand`
  // — so the settings patch here has to move `remoteCommand` for this session to be evicted at all.
  it('evicts the changed session itself, so a reopen rebuilds it rather than resuming the old one', async () => {
    const path = join(home, 'a')
    await mkdir(path, { recursive: true })
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path, remoteCommand: null }])
    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(2)

    const outcome = await mutate({
      op: 'setWorkspaceSettings',
      id: 'a',
      settings: { claudeCommand: 'claude --model opus', remoteCommand: 'orb -m dev-vm' },
    })
    expect(outcome).toEqual({ outcome: 'written' })
    expect(recordedPtys.every((pty) => pty.killed)).toBe(true)

    await openWorkspace('a')
    expect(recordedPtys).toHaveLength(4)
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

  it('does not broadcast after a refused mutation', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])
    const open = fakeWindow()
    windows.push(open)

    await mutate({ op: 'rename', id: 'missing-id', name: 'x' })

    expect(open.webContents.send).not.toHaveBeenCalled()
  })

  it('does not broadcast after a failed mutation', async () => {
    await writeFile(workspacesFile(), '{ not json')
    const open = fakeWindow()
    windows.push(open)

    await mutate({ op: 'rename', id: 'a', name: 'x' })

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

  // P5-R6: the broadcast belongs to the writer, not to the mutate handler. Task 7 adds three more
  // writers, and a broadcast wired at a call site leaves every one of them silently stale. Nothing
  // above catches that: move the broadcast into the handler and every other case here stays green.
  it('broadcasts for a write that did not come through the mutate handler', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])
    const open = fakeWindow()
    windows.push(open)

    const { readWorkspaces, writeWorkspaces } = await import('../../src/main/configStore.ts')
    const current = await readWorkspaces()
    if (!current.ok) throw new Error(current.error)
    expect(await writeWorkspaces(current.workspaces)).toEqual({ ok: true })

    expect(open.webContents.send).toHaveBeenCalledWith('config:changed')
  })
})

// The seam between "the renderer asks" and "the dialog is shown": both sides of it are tested
// elsewhere, so a handler that answered `true` without ever showing a box went unnoticed.
describe('workspaces:confirmRemove', () => {
  it('shows the box built from the list on disk, and answers false for Cancel', async () => {
    await writeWorkspacesFile([
      { id: 'a', name: 'Alpha', path: '/a' },
      { id: 'a1', name: 'fix', path: '/a/fix', parentID: 'a' },
    ])

    await expect(confirmRemove('a')).resolves.toBe(false)

    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    const call = dialog.showMessageBox.mock.calls[0]!
    const options = call[call.length - 1] as { message: string; buttons: string[] }
    expect(options.message).toBe('Remove workspace "Alpha" and its worktree from StewardX?')
    expect(options.buttons).toEqual(['Remove', 'Cancel'])
  })

  it('answers true for Remove', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])
    dialog.showMessageBox.mockResolvedValue({ response: 0 })

    await expect(confirmRemove('a')).resolves.toBe(true)
  })

  it('answers false without asking when the id is not a string', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])

    await expect(confirmRemove(42)).resolves.toBe(false)

    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('answers false without asking when the config cannot be read', async () => {
    await writeFile(workspacesFile(), '{ not json')
    dialog.showMessageBox.mockResolvedValue({ response: 0 })

    await expect(confirmRemove('a')).resolves.toBe(false)

    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })

  it('answers false without asking for an id that is not in the list', async () => {
    await writeWorkspacesFile([{ id: 'a', name: 'Alpha', path: '/a' }])
    dialog.showMessageBox.mockResolvedValue({ response: 0 })

    await expect(confirmRemove('gone')).resolves.toBe(false)

    expect(dialog.showMessageBox).not.toHaveBeenCalled()
  })
})
