import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reimportFromSteward } from '../../src/main/reimportFromSteward.ts'

let root: string
let stewardDir: string
let stewardxDir: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stewardx-reimport-'))
  stewardDir = join(root, 'steward')
  stewardxDir = join(root, 'stewardx')
  await mkdir(stewardDir, { recursive: true })
  process.env.STEWARDX_STEWARD_CONFIG_DIR = stewardDir
  process.env.STEWARDX_CONFIG_DIR = stewardxDir
})

afterEach(async () => {
  delete process.env.STEWARDX_STEWARD_CONFIG_DIR
  delete process.env.STEWARDX_CONFIG_DIR
  await rm(root, { recursive: true, force: true })
})

function fakeDialog(response: number) {
  return { showMessageBox: vi.fn().mockResolvedValue({ response }) }
}

describe('reimportFromSteward', () => {
  it('writes nothing on Cancel', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), JSON.stringify({ workspaces: [{ id: 'a', name: 'A', path: '/a' }] }))
    const dialog = fakeDialog(1)

    await reimportFromSteward(dialog, undefined)

    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    await expect(readFile(join(stewardxDir, 'workspaces.json'), 'utf8')).rejects.toThrow()
  })

  it('copies Steward’s file on Re-import, showing no further dialog', async () => {
    const source = JSON.stringify({ workspaces: [{ id: 'a', name: 'A', path: '/a' }] })
    await writeFile(join(stewardDir, 'workspaces.json'), source)
    const dialog = fakeDialog(0)

    await reimportFromSteward(dialog, undefined)

    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    expect(await readFile(join(stewardxDir, 'workspaces.json'), 'utf8')).toBe(source)
  })

  it('replaces an existing StewardX file, since it always passes overwrite: true', async () => {
    const source = JSON.stringify({ workspaces: [{ id: 'a', name: 'A', path: '/a' }] })
    await writeFile(join(stewardDir, 'workspaces.json'), source)
    await mkdir(stewardxDir, { recursive: true })
    await writeFile(join(stewardxDir, 'workspaces.json'), JSON.stringify({ workspaces: [] }))
    const dialog = fakeDialog(0)

    await reimportFromSteward(dialog, undefined)

    expect(await readFile(join(stewardxDir, 'workspaces.json'), 'utf8')).toBe(source)
  })

  it('shows an info dialog when Steward has nothing to import', async () => {
    const dialog = fakeDialog(0)

    await reimportFromSteward(dialog, undefined)

    expect(dialog.showMessageBox).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'info', message: 'Nothing to re-import.' }),
    )
  })

  it('shows an error dialog with the failure verbatim when the write fails', async () => {
    await writeFile(join(stewardDir, 'workspaces.json'), JSON.stringify({ workspaces: [] }))
    const sealed = join(root, 'sealed')
    await mkdir(sealed, { recursive: true })
    await chmod(sealed, 0o555)
    process.env.STEWARDX_CONFIG_DIR = join(sealed, 'stewardx')
    const dialog = fakeDialog(0)

    await reimportFromSteward(dialog, undefined)
    await chmod(sealed, 0o755)

    const call = dialog.showMessageBox.mock.calls[1]![0] as { type: string; message: string; detail: string }
    expect(call.type).toBe('error')
    expect(call.message).toBe('Re-import failed.')
    expect(call.detail.length).toBeGreaterThan(0)
  })

  it('shows the confirmation on the given window when one is passed', async () => {
    const dialog = fakeDialog(1)
    const window = {} as import('electron').BrowserWindow

    await reimportFromSteward(dialog, window)

    expect(dialog.showMessageBox).toHaveBeenCalledWith(window, expect.objectContaining({ type: 'warning' }))
  })
})
