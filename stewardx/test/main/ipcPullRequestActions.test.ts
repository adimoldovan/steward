import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PullRequestActionsWiring } from '../../src/main/worktreePullRequestActions.ts'

type IpcCallback = (event: unknown, ...args: unknown[]) => unknown

const { ipcHandlers, ipcListeners, wirings } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, IpcCallback>(),
  ipcListeners: new Map<string, IpcCallback>(),
  wirings: [] as PullRequestActionsWiring[],
}))

vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcCallback) => ipcHandlers.set(channel, fn),
    on: (channel: string, fn: IpcCallback) => ipcListeners.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: vi.fn(), trashItem: vi.fn(), openExternal: vi.fn(() => Promise.resolve()) },
  dialog: { showMessageBox: vi.fn() },
}))

// The real wiring is pinned against fakes in `worktreePullRequestActions.test.ts`. Here only the
// `handle`/`on` adapters `ipc.ts` hands it are under test: Electron calls back with the event first,
// and the wiring must never see it.
vi.mock('../../src/main/worktreePullRequestActions.ts', () => ({
  wirePullRequestActions: (wiring: PullRequestActionsWiring) => wirings.push(wiring),
}))

const { registerHandlers } = await import('../../src/main/ipc.ts')

let home: string
let originalHome: string | undefined

beforeEach(async () => {
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'stewardx-ipc-pr-actions-home-'))
  await mkdir(join(home, 'steward-config'), { recursive: true })
  await mkdir(join(home, 'stewardx-config'), { recursive: true })
  process.env.HOME = home
  process.env.STEWARDX_STEWARD_CONFIG_DIR = join(home, 'steward-config')
  process.env.STEWARDX_CONFIG_DIR = join(home, 'stewardx-config')
  ipcHandlers.clear()
  ipcListeners.clear()
  wirings.length = 0
  registerHandlers(undefined, undefined, { openInVSCode: vi.fn(), openInITerm: vi.fn() })
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

it('drops the IPC event before a handle callback reaches the wiring', async () => {
  expect(wirings).toHaveLength(1)
  const received: unknown[][] = []
  wirings[0]!.handle('test:handle', (...args) => {
    received.push(args)
    return 'answer'
  })

  const answer = await ipcHandlers.get('test:handle')!({ sender: 'fake event' }, 'w1')

  expect(received).toEqual([['w1']])
  expect(answer).toBe('answer')
})

it('drops the IPC event before an on callback reaches the wiring', () => {
  expect(wirings).toHaveLength(1)
  const received: unknown[][] = []
  wirings[0]!.on('test:on', (...args) => received.push(args))

  ipcListeners.get('test:on')!({ sender: 'fake event' }, 'w1')

  expect(received).toEqual([['w1']])
})
