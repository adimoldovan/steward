import { Terminal } from '@xterm/xterm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalPaneView } from '../../../src/renderer/terminalPane.ts'
import type { SessionKey } from '../../../src/shared/session.ts'
import { sessionKey } from '../../../src/shared/session.ts'

/**
 * The renderer half of the attach/detach pair: main forwards a key's output only while some view
 * is attached, so a pane that goes away without saying so keeps its workspace's stream flowing.
 */
describe('TerminalPaneView', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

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

  /**
   * The snapshot and the chunks held while it was in flight are disjoint by construction —
   * `SessionManager.attach` adds the key and reads the buffer in one synchronous turn — so the held
   * text is written whole. The chunk here starts with what the snapshot ends with (a blank line,
   * which Claude Code prints constantly); trimming that as a duplicate would eat real output.
   */
  it('writes the held chunk whole, even where it repeats the snapshot tail', async () => {
    const key = sessionKey('a', 'claude')
    const write = vi.spyOn(Terminal.prototype, 'write').mockImplementation(() => {})
    let deliver: ((key: SessionKey, data: string) => void) | null = null
    const detach = vi.fn()
    Object.defineProperty(window, 'stewardx', {
      configurable: true,
      value: {
        terminals: {
          detach,
          resize: vi.fn(),
          onData: (cb: (key: SessionKey, data: string) => void) => {
            deliver = cb
            return () => {}
          },
          onExit: () => () => {},
          attach: (): Promise<{ buffered: string; alive: boolean }> => {
            deliver?.(key, '\r\nline two\r\n')
            return Promise.resolve({ buffered: 'line one\r\n', alive: true })
          },
        },
      },
    })

    const pane = new TerminalPaneView(key)
    await pane.start()
    expect(write.mock.calls.map((call) => call[0])).toEqual(['line one\r\n', '\r\nline two\r\n'])
    pane.dispose()
  })

  /**
   * Copy on selection. The guard matters more than the copy: clearing a selection fires the same
   * event with nothing selected, and copying that would wipe the clipboard on a stray click.
   *
   * Driven through the listener the constructor actually registers — captured off
   * `onSelectionChange` rather than exposed by a test-only method — so a pane that stopped
   * subscribing would fail these, not pass them.
   */
  describe('copy on selection', () => {
    const original = Object.getOwnPropertyDescriptor(Terminal.prototype, 'onSelectionChange')

    afterEach(() => {
      if (original !== undefined) Object.defineProperty(Terminal.prototype, 'onSelectionChange', original)
    })

    function paneWithClipboard(selected: string): {
      copy: ReturnType<typeof vi.fn>
      fire: () => void
      pane: TerminalPaneView
      disposeListener: ReturnType<typeof vi.fn>
    } {
      Object.defineProperty(window, 'stewardx', {
        configurable: true,
        value: { terminals: { detach: vi.fn() } },
      })
      vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue(selected)
      let listener: (() => void) | null = null
      const disposeListener = vi.fn()
      // Replaced through its descriptor rather than `vi.spyOn`: xterm declares this a readonly
      // property but implements it as a getter that reaches into the terminal's core, so spying
      // the property invokes it and throws before the pane is ever built. `afterEach` puts the
      // original back.
      Object.defineProperty(Terminal.prototype, 'onSelectionChange', {
        configurable: true,
        get: () => (handler: () => void) => {
          listener = handler
          return { dispose: disposeListener }
        },
      })
      const copy = vi.fn()
      const pane = new TerminalPaneView(sessionKey('a', 'claude'), copy)
      if (listener === null) throw new Error('the pane never subscribed to selection changes')
      return { copy, fire: listener, pane, disposeListener }
    }

    it('copies a selection as it is made', () => {
      const { copy, fire, pane } = paneWithClipboard('selected text')
      fire()
      expect(copy).toHaveBeenCalledWith('selected text')
      pane.dispose()
    })

    it('leaves the clipboard alone when the selection is cleared', () => {
      const { copy, fire, pane } = paneWithClipboard('')
      fire()
      expect(copy).not.toHaveBeenCalled()
      pane.dispose()
    })

    it('unsubscribes on dispose', () => {
      const { pane, disposeListener } = paneWithClipboard('text')
      expect(disposeListener).not.toHaveBeenCalled()
      pane.dispose()
      expect(disposeListener).toHaveBeenCalled()
    })
  })
})
