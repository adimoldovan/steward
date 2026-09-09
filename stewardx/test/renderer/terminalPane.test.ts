import { describe, expect, it, vi } from 'vitest'
import { TerminalPaneView } from '../../src/renderer/terminalPane.ts'
import { sessionKey } from '../../src/shared/session.ts'

/**
 * The renderer half of the attach/detach pair: main forwards a key's output only while some view
 * is attached, so a pane that goes away without saying so keeps its workspace's stream flowing.
 */
describe('TerminalPaneView', () => {
  it('detaches its key on dispose', () => {
    const detach = vi.fn()
    Object.defineProperty(window, 'stewardx', {
      configurable: true,
      value: { terminals: { detach } },
    })
    const key = sessionKey('a', 'claude')
    const pane = new TerminalPaneView(key)
    expect(detach).not.toHaveBeenCalled()
    pane.dispose()
    expect(detach).toHaveBeenCalledWith(key)
  })
})
