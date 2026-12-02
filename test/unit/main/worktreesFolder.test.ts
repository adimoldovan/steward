import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readWorktreesFolder, writeWorktreesFolder } from '../../../src/main/configStore.ts'
import { chooseWorktreesFolder } from '../../../src/main/worktreesFolder.ts'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'steward-worktrees-folder-'))
  process.env.STEWARD_CONFIG_DIR = root
})

afterEach(async () => {
  delete process.env.STEWARD_CONFIG_DIR
  await rm(root, { recursive: true, force: true })
})

/** `response` is the message box's button: 0 Choose Folder…, 1 Use Default, 2 Cancel. */
function fakePicker(response: number, picked: { canceled: boolean; filePaths: string[] }) {
  return {
    showMessageBox: vi.fn().mockResolvedValue({ response }) as never,
    showOpenDialog: vi.fn().mockResolvedValue(picked) as never,
  }
}

describe('chooseWorktreesFolder', () => {
  it('saves the folder the picker returns', async () => {
    const dialog = fakePicker(0, { canceled: false, filePaths: ['/Users/Shared/wt'] })
    await chooseWorktreesFolder(dialog, undefined)
    expect(await readWorktreesFolder()).toBe('/Users/Shared/wt')
  })

  it('opens the picker at the current folder, and keeps that folder when the picker is cancelled', async () => {
    await writeWorktreesFolder('/Users/Shared/wt')
    const dialog = fakePicker(0, { canceled: true, filePaths: [] })
    await chooseWorktreesFolder(dialog, undefined)
    expect(vi.mocked(dialog.showOpenDialog as (o: unknown) => unknown)).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: '/Users/Shared/wt' }),
    )
    expect(await readWorktreesFolder()).toBe('/Users/Shared/wt')
  })

  it.each([
    ['Use Default goes back to the default', 1, null],
    ['Cancel changes nothing', 2, '/Users/Shared/wt'],
  ])('%s, without opening the picker', async (_name, response, expected) => {
    await writeWorktreesFolder('/Users/Shared/wt')
    const dialog = fakePicker(response, { canceled: false, filePaths: ['/elsewhere'] })
    await chooseWorktreesFolder(dialog, undefined)
    expect(await readWorktreesFolder()).toBe(expected)
    expect(dialog.showOpenDialog).not.toHaveBeenCalled()
  })
})
