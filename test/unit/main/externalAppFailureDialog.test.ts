import { describe, expect, it, vi } from 'vitest'
import { showExternalAppFailure } from '../../../src/main/externalAppFailureDialog.ts'

function fakeDialog() {
  return { showMessageBox: vi.fn().mockResolvedValue({ response: 0 }) }
}

describe('showExternalAppFailure', () => {
  it('shows the exact message on the given window', async () => {
    const dialog = fakeDialog()
    const window = {} as import('electron').BrowserWindow

    await showExternalAppFailure(dialog, window, "Couldn't open VS Code: exit code 1")

    expect(dialog.showMessageBox).toHaveBeenCalledWith(
      window,
      expect.objectContaining({ message: "Couldn't open VS Code: exit code 1" }),
    )
  })

  // MUTATION: always calling the two-argument form (ignoring an undefined window) throws instead
  // of showing anything when no window is open.
  it('shows the single-argument form when there is no window', async () => {
    const dialog = fakeDialog()

    await showExternalAppFailure(dialog, undefined, 'boom')

    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }))
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
  })
})
