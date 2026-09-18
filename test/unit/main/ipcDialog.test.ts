import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The two dialog handlers the New Worktree sheet's Folder row and Prompt tab need: no folder/file
 * picker was already exposed to the renderer — `addWorkspace.ts`'s own picker is main-process-only,
 * for `File ▸ Add Workspace…`. Same `ipcMain`/`dialog` stand-in `ipc.test.ts` uses, extended with
 * `showOpenDialog`.
 */

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown

const { handlers, openDialog } = vi.hoisted(() => ({
  handlers: new Map<string, IpcHandler>(),
  openDialog: { canceled: false, filePaths: [] as string[] },
}))

vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
    on: (channel: string, fn: IpcHandler) => handlers.set(channel, fn),
  },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { showItemInFolder: () => {} },
  dialog: {
    showMessageBox: () => Promise.resolve({ response: 1 }),
    showOpenDialog: () => Promise.resolve(openDialog),
  },
}))

const { registerHandlers, MAX_CHOSEN_TEXT_FILE_BYTES } = await import('../../../src/main/ipc.ts')

let home: string
let originalHome: string | undefined

beforeEach(async () => {
  originalHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), 'stewardx-ipc-dialog-'))
  process.env.HOME = home
  process.env.STEWARDX_STEWARD_CONFIG_DIR = join(home, 'steward-config')
  process.env.STEWARDX_CONFIG_DIR = join(home, 'stewardx-config')
  handlers.clear()
  openDialog.canceled = false
  openDialog.filePaths = []
  registerHandlers()
})

afterEach(async () => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(home, { recursive: true, force: true })
})

function handler(channel: string): IpcHandler {
  const fn = handlers.get(channel)
  if (fn === undefined) throw new Error(`no handler registered for ${channel}`)
  return fn
}

describe('dialog:chooseFolder', () => {
  it('returns the picked path', async () => {
    openDialog.filePaths = ['/tmp/picked-folder']
    expect(await handler('dialog:chooseFolder')({}, '/tmp')).toBe('/tmp/picked-folder')
  })

  // MUTATION: not checking `canceled` and returning `filePaths[0]` regardless would return
  // `undefined` here instead of `null` — Cancel must read as "nothing chosen", not a bad path.
  it('returns null on cancel', async () => {
    openDialog.canceled = true
    expect(await handler('dialog:chooseFolder')({}, '/tmp')).toBeNull()
  })
})

describe('dialog:chooseTextFile', () => {
  it('reads the picked file as UTF-8 text', async () => {
    const path = join(home, 'prompt.md')
    await writeFile(path, 'Fix the login flow', 'utf8')
    openDialog.filePaths = [path]
    expect(await handler('dialog:chooseTextFile')({})).toEqual({
      fileName: 'prompt.md',
      contents: 'Fix the login flow',
    })
  })

  it('returns null on cancel', async () => {
    openDialog.canceled = true
    expect(await handler('dialog:chooseTextFile')({})).toBeNull()
  })

  // MUTATION: letting `readFile`'s rejection propagate instead of catching it would reject the
  // handler's promise outright rather than resolving to the `'unreadable'` the Prompt tab expects.
  it("returns 'unreadable' when the picked file can't be read", async () => {
    openDialog.filePaths = [join(home, 'does-not-exist.md')]
    expect(await handler('dialog:chooseTextFile')({})).toBe('unreadable')
  })

  // Both sides of the size cap (finding 6): a file at the limit still reads, one byte over it
  // reads as 'unreadable' — same as a decode failure, so the Prompt tab needs no new state.
  it('reads a file exactly at the cap', async () => {
    const path = join(home, 'at-cap.md')
    await writeFile(path, 'a'.repeat(MAX_CHOSEN_TEXT_FILE_BYTES), 'utf8')
    openDialog.filePaths = [path]
    const result = await handler('dialog:chooseTextFile')({})
    expect(result).not.toBe('unreadable')
    expect((result as { contents: string }).contents.length).toBe(MAX_CHOSEN_TEXT_FILE_BYTES)
  })

  // MUTATION: reading the file before checking its size (or omitting the check) would still
  // resolve this to the file's contents instead of 'unreadable'.
  it("returns 'unreadable' one byte over the cap, without reading it into memory first", async () => {
    const path = join(home, 'over-cap.md')
    await writeFile(path, 'a'.repeat(MAX_CHOSEN_TEXT_FILE_BYTES + 1), 'utf8')
    openDialog.filePaths = [path]
    expect(await handler('dialog:chooseTextFile')({})).toBe('unreadable')
  })
})
