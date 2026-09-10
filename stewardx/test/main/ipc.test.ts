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

describe('files:pathKind and files:bytes', () => {
  it('tells a file, a directory and a vanished path apart, expanding a tilde on the way', async () => {
    await mkdir(join(home, 'project', 'src'), { recursive: true })
    await writeFile(join(home, 'project', 'a.txt'), 'x')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
    const pathKind = handlers.get('files:pathKind')

    expect(await pathKind?.(null, 'w1', '~/project/a.txt')).toBe('file')
    expect(await pathKind?.(null, 'w1', '~/project/src')).toBe('directory')
    expect(await pathKind?.(null, 'w1', '~/project/nope.txt')).toBe('missing')
  })

  // The same boundary `list`, `read` and `write` enforce, and the reason the bytes go through the
  // main process at all: a preview must not be a way to read anything the rest of the bridge won't.
  it('refuses a path outside the workspace, and an unknown workspace, from both', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    await writeFile(join(home, 'secret.txt'), 'private')
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])
    const pathKind = handlers.get('files:pathKind')
    const bytes = handlers.get('files:bytes')

    expect(await pathKind?.(null, 'w1', join(home, 'project', '..', 'secret.txt'))).toBe('missing')
    expect(await bytes?.(null, 'w1', join(home, 'project', '..', 'secret.txt'))).toBeNull()
    expect(await pathKind?.(null, 'w1', join(home, 'secret.txt'))).toBe('missing')
    expect(await bytes?.(null, 'w1', join(home, 'secret.txt'))).toBeNull()
    expect(await pathKind?.(null, 'nope', join(home, 'project'))).toBe('missing')
    expect(await bytes?.(null, 'nope', join(home, 'project'))).toBeNull()
  })

  it('hands back the file’s bytes verbatim, not a decode of them', async () => {
    await mkdir(join(home, 'project'), { recursive: true })
    // Bytes that are not valid UTF-8: `files:read` classifies this as nonText, which is exactly
    // what routes it here, so a lossy round trip would corrupt every image it previews.
    await writeFile(join(home, 'project', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]))
    await writeWorkspaces([{ id: 'w1', name: 'project', path: '~/project' }])

    const bytes = await handlers.get('files:bytes')?.(null, 'w1', join(home, 'project', 'a.png'))
    expect([...(bytes as Uint8Array)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
  })
})
