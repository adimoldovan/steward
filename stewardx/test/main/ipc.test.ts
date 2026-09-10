import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ListResult } from '../../src/main/fileSystem.ts'

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

// registerHandlers() only registers closures at call time — it never touches a real Electron
// runtime until one of them fires — so a minimal ipcMain/BrowserWindow/shell stand-in is enough
// to capture and invoke those closures directly, the same way `menuTemplate` is tested without a
// real `Menu`.
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, IpcHandler>() }))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: () => {} },
}))

const { registerHandlers } = await import('../../src/main/ipc.ts')

let home: string
let stewardDir: string
let originalHome: string | undefined

beforeEach(async () => {
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'stewardx-ipc-home-'))
  stewardDir = join(home, 'steward-config')
  await mkdir(stewardDir, { recursive: true })
  process.env.HOME = home
  process.env.STEWARDX_STEWARD_CONFIG_DIR = stewardDir
  process.env.STEWARDX_CONFIG_DIR = join(home, 'stewardx-config')
  handlers.clear()
  registerHandlers()
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

async function writeWorkspaces(workspaces: Array<{ id: string; name: string; path: string }>): Promise<void> {
  await writeFile(join(stewardDir, 'workspaces.json'), JSON.stringify({ workspaces }))
}

describe('files:list — tilde expansion (Important 1)', () => {
  it('expands a leading ~ in the dirPath the renderer sends, the same way workspaceRoot already expands the root', async () => {
    await mkdir(join(home, 'project', 'src'), { recursive: true })
    await writeFile(join(home, 'project', 'a.txt'), 'x')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const list = handlers.get('files:list')
    expect(list).toBeDefined()
    const result = (await list!({}, 'w1', '~/project')) as ListResult

    expect(result.kind).toBe('ok')
    expect(result.kind === 'ok' ? result.entries.map((entry) => entry.name).sort() : null).toEqual(['a.txt', 'src'])
  })

  it('still refuses a dirPath that escapes the root once the tilde is expanded', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    await mkdir(join(home, 'elsewhere'), { recursive: true })
    await writeFile(join(home, 'elsewhere', 'secret.txt'), 'secret')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', '~/elsewhere')) as ListResult

    expect(result).toEqual({ kind: 'unavailable' })
  })
})

describe('files:list — unavailable vs. empty root (Important 3)', () => {
  it('reports a root that does not exist as unavailable, not as an empty listing', async () => {
    await writeWorkspaces([{ id: 'w1', name: 'gone', path: join(home, 'dead-mount') }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', join(home, 'dead-mount'))) as ListResult

    expect(result).toEqual({ kind: 'unavailable' })
  })

  it('reports a root that is a plain file as unavailable', async () => {
    await writeFile(join(home, 'not-a-folder'), 'x')
    await writeWorkspaces([{ id: 'w1', name: 'file', path: join(home, 'not-a-folder') }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', join(home, 'not-a-folder'))) as ListResult

    expect(result).toEqual({ kind: 'unavailable' })
  })

  it('reports a genuinely empty, readable root as ok with zero entries', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    await writeWorkspaces([{ id: 'w1', name: 'project', path: join(home, 'project') }])

    const list = handlers.get('files:list')!
    const result = (await list({}, 'w1', join(home, 'project'))) as ListResult

    expect(result).toEqual({ kind: 'ok', entries: [] })
  })
})

describe('uiState:wordWrap', () => {
  it('round-trips the setting and ignores a value that is not a boolean', async () => {
    const read = handlers.get('uiState:wordWrap')!
    const write = handlers.get('uiState:setWordWrap')!

    expect(await read({})).toBe(false)

    await write({}, true)
    expect(await read({})).toBe(true)

    await write({}, 'off')
    expect(await read({})).toBe(true)
  })
})
