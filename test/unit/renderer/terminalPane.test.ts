import { Terminal } from '@xterm/xterm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalPaneView } from '../../../src/renderer/terminalPane.ts'
import type { SessionKey } from '../../../src/shared/session.ts'
import { sessionKey } from '../../../src/shared/session.ts'

function termOf(pane: TerminalPaneView): Terminal {
  return (pane as unknown as { term: Terminal }).term
}

/** xterm parses what it is written asynchronously; its own `write` callback is the only join. */
function flushWrites(pane: TerminalPaneView): Promise<void> {
  return new Promise((resolve) => termOf(pane).write('', resolve))
}

/**
 * The renderer half of the attach/detach pair: main forwards a key's output only while some view
 * is attached, so a pane that goes away without saying so keeps its workspace's stream flowing.
 */
describe('TerminalPaneView', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('detaches its key on dispose', () => {
    const detach = vi.fn()
    Object.defineProperty(window, 'steward', {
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
    const write = vi
      .spyOn(Terminal.prototype, 'write')
      .mockImplementation((_data: string | Uint8Array, done?: () => void) => done?.())
    let deliver: ((key: SessionKey, data: string) => void) | null = null
    const detach = vi.fn()
    Object.defineProperty(window, 'steward', {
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
   * xterm replies to a device query by writing the answer back as input. A replayed buffer carries
   * the queries a past session asked, so the answers would be typed into whatever is running now —
   * which is how an auto-run `claude --continue` came out as `1;2cclaude --continue`. The positive
   * control is the second half: a query in live output is still answered.
   */
  it('swallows the replies xterm makes to replayed device queries', async () => {
    const key = sessionKey('a', 'claude')
    const write = vi.fn()
    const listeners: Array<(key: SessionKey, data: string) => void> = []
    Object.defineProperty(window, 'steward', {
      configurable: true,
      value: {
        terminals: {
          detach: vi.fn(),
          resize: vi.fn(),
          write,
          writeBinary: vi.fn(),
          onData: (cb: (key: SessionKey, data: string) => void) => {
            listeners.push(cb)
            return () => {}
          },
          onExit: () => () => {},
          attach: (): Promise<{ buffered: string; alive: boolean }> => {
            // Held chunks come from the pty running now, so their queries still get answered.
            for (const listener of listeners) listener(key, '\u001b[5n')
            // DA, DSR and cursor position: the three a Claude Code session asks at startup.
            return Promise.resolve({ buffered: '\u001b[c\u001b[5n\u001b[6n', alive: true })
          },
        },
      },
    })

    const pane = new TerminalPaneView(key)
    await pane.start()
    await flushWrites(pane)
    expect(write.mock.calls.map((call) => call[1])).toEqual(['\u001b[0n'])

    for (const listener of listeners) listener(key, '\u001b[c')
    await flushWrites(pane)
    expect(write.mock.calls.map((call) => call[1])).toEqual(['\u001b[0n', '\u001b[?1;2c'])
    pane.dispose()
  })

  /**
   * The resize after a replay is what makes Claude Code redraw a screen the replay got wrong, but
   * the kernel sends SIGWINCH only on a change, and a re-selected pane is usually the size it was.
   * The restore waits, because Node reads the size late and two back-to-back resizes look like none.
   * The second case is the control: with nothing replayed there is nothing to repair. A fit inside
   * the shrink, as the ResizeObserver's first one can be, must not restore early, the restore must
   * send the size the pane has by then rather than the one it had at the shrink, and the fit after
   * the timer checks the shrink happens once, not on every later fit.
   */
  it.each([
    ['repaints through another size after a replay', 'scrollback\r\n', [23], [23], [23, 30], [23, 30, 30]],
    ['does not shrink when nothing was replayed', '', [24], [24, 30], [24, 30], [24, 30, 30]],
  ])('%s', async (_name, buffered, beforeTimer, duringShrink, afterTimer, afterRefit) => {
    vi.useFakeTimers()
    const key = sessionKey('a', 'claude')
    vi.spyOn(Terminal.prototype, 'write').mockImplementation(
      (_data: string | Uint8Array, done?: () => void) => done?.(),
    )
    const resize = vi.fn()
    Object.defineProperty(window, 'steward', {
      configurable: true,
      value: {
        terminals: {
          detach: vi.fn(),
          resize,
          onData: () => () => {},
          onExit: () => () => {},
          attach: () => Promise.resolve({ buffered, alive: true }),
        },
      },
    })
    const rowsSent = (): number[] => resize.mock.calls.map((call) => call[2] as number)

    const pane = new TerminalPaneView(key)
    vi.spyOn(pane.el, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100))
    vi.spyOn((pane as unknown as { fit: { fit: () => void } }).fit, 'fit').mockImplementation(() => {})
    termOf(pane).resize(80, 24)
    await pane.start()
    expect(rowsSent()).toEqual(beforeTimer)
    termOf(pane).resize(80, 30)
    ;(pane as unknown as { fitNow: () => void }).fitNow()
    expect(rowsSent()).toEqual(duringShrink)
    vi.advanceTimersByTime(1000)
    expect(rowsSent()).toEqual(afterTimer)
    ;(pane as unknown as { fitNow: () => void }).fitNow()
    expect(rowsSent()).toEqual(afterRefit)
    pane.dispose()
  })

  /**
   * `write` throws its own error past the watermark, and a throw skips the callback — so a counter
   * raised outside the `try` would stay raised and deaden the pane's input for the rest of its life.
   */
  it('keeps taking input when the replay write throws', async () => {
    const key = sessionKey('a', 'claude')
    const write = vi.fn()
    vi.spyOn(Terminal.prototype, 'write')
      .mockImplementationOnce(() => {
        throw new Error('write data discarded, use flow control to avoid losing data')
      })
      .mockImplementation((_data: string | Uint8Array, done?: () => void) => done?.())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    Object.defineProperty(window, 'steward', {
      configurable: true,
      value: {
        terminals: {
          detach: vi.fn(),
          resize: vi.fn(),
          write,
          writeBinary: vi.fn(),
          onData: () => () => {},
          onExit: () => () => {},
          attach: (): Promise<{ buffered: string; alive: boolean }> =>
            Promise.resolve({ buffered: 'line one\r\n', alive: true }),
        },
      },
    })

    const pane = new TerminalPaneView(key)
    await pane.start()
    termOf(pane).input('x')
    expect(write).toHaveBeenCalledWith(key, 'x')
    // Also pins which write threw: the replay's, rather than a later one the mock happened to catch.
    expect(warn).toHaveBeenCalledWith('Failed to replay a terminal buffer', expect.any(Error))
    pane.dispose()
  })

  /**
   * The suppression sits below the exit branch, because no reply xterm makes is a bare CR: a pane
   * whose pty died still restarts on ⏎ while its replay parses, which is the only affordance that
   * pane has left.
   */
  it('still restarts on ⏎ while a replay is parsing', async () => {
    const key = sessionKey('a', 'claude')
    const restart = vi.fn(() => Promise.resolve(true))
    Object.defineProperty(window, 'steward', {
      configurable: true,
      value: {
        terminals: {
          detach: vi.fn(),
          resize: vi.fn(),
          restart,
          write: vi.fn(),
          writeBinary: vi.fn(),
          onData: () => () => {},
          onExit: () => () => {},
          attach: (): Promise<{ buffered: string; alive: boolean }> =>
            Promise.resolve({ buffered: '\u001b[c', alive: false }),
        },
      },
    })

    const pane = new TerminalPaneView(key)
    await pane.start()
    termOf(pane).input('\r')
    expect(restart).toHaveBeenCalledWith(key)
    await flushWrites(pane)
    pane.dispose()
  })

  /**
   * The unpark prompt (#110) asks when the reader types. `onData` also carries xterm's replies to
   * live device queries and focus reports, and a prompt on those would open with no one typing.
   */
  it('reports typing for a key and a paste, not for a query reply or a focus report', async () => {
    const key = sessionKey('a', 'claude')
    const write = vi.fn()
    let deliver: ((key: SessionKey, data: string) => void) | null = null
    Object.defineProperty(window, 'steward', {
      configurable: true,
      value: {
        terminals: {
          domRenderer: true,
          detach: vi.fn(),
          resize: vi.fn(),
          write,
          writeBinary: vi.fn(),
          onData: (cb: (key: SessionKey, data: string) => void) => {
            deliver = cb
            return () => {}
          },
          onExit: () => () => {},
          attach: (): Promise<{ buffered: string; alive: boolean }> => Promise.resolve({ buffered: '', alive: true }),
        },
      },
    })
    const onTyped = vi.fn()
    const pane = new TerminalPaneView(key, undefined, onTyped)
    document.body.append(pane.el)
    pane.mount()
    await pane.start()

    deliver!(key, '\u001b[c\u001b[?1004h')
    await flushWrites(pane)
    const textarea = pane.el.querySelector('textarea')!
    textarea.dispatchEvent(new FocusEvent('focus'))
    // Positive control: both reached the pty, so the silence below is the filter, not a dead pane.
    expect(write.mock.calls.map((call) => call[1])).toEqual(expect.arrayContaining(['\u001b[?1;2c', '\u001b[I']))
    expect(onTyped).not.toHaveBeenCalled()

    // The key's text goes with it: Enter is what lets a seed through Claude's trust dialog.
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', keyCode: 65, bubbles: true }))
    expect(onTyped).toHaveBeenCalledTimes(1)
    expect(onTyped).toHaveBeenLastCalledWith('a')
    textarea.dispatchEvent(new Event('paste', { bubbles: true }))
    expect(onTyped).toHaveBeenCalledTimes(2)
    expect(onTyped).toHaveBeenLastCalledWith('')
    // Shift+Enter is written by the pane's own key handler, past xterm's `onKey`.
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, shiftKey: true, bubbles: true }))
    expect(write).toHaveBeenLastCalledWith(key, '\u001b\r')
    expect(onTyped).toHaveBeenCalledTimes(3)
    expect(onTyped).toHaveBeenLastCalledWith('\u001b\r')
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }))
    expect(onTyped).toHaveBeenLastCalledWith('\r')
    pane.dispose()
  })

  /**
   * A program that cannot reach the Mac's pasteboard (Claude Code in a VM or over ssh) copies with
   * OSC 52. A replayed one is a stale copy; a `?` is a read, which is never answered.
   */
  it('copies an OSC 52 write from live output, not from a replay or a read', async () => {
    const key = sessionKey('a', 'claude')
    const write = vi.fn()
    let deliver: ((key: SessionKey, data: string) => void) | null = null
    Object.defineProperty(window, 'steward', {
      configurable: true,
      value: {
        terminals: {
          detach: vi.fn(),
          resize: vi.fn(),
          write,
          writeBinary: vi.fn(),
          onData: (cb: (key: SessionKey, data: string) => void) => {
            deliver = cb
            return () => {}
          },
          onExit: () => () => {},
          attach: (): Promise<{ buffered: string; alive: boolean }> =>
            Promise.resolve({ buffered: `\u001b]52;c;${btoa('stale')}\u0007`, alive: true }),
        },
      },
    })
    const copy = vi.fn()
    const pane = new TerminalPaneView(key, copy)
    await pane.start()
    await flushWrites(pane)
    expect(copy).not.toHaveBeenCalled()

    deliver!(key, '\u001b]52;c;?\u0007')
    deliver!(key, '\u001b]52;c;\u0007')
    // "héllo ✓" as UTF-8, so a decoder that read bytes as Latin-1 would fail.
    deliver!(key, '\u001b]52;c;aMOpbGxvIOKckw==\u0007')
    await flushWrites(pane)
    expect(copy.mock.calls).toEqual([['héllo ✓']])
    expect(write).not.toHaveBeenCalled()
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
      Object.defineProperty(window, 'steward', {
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
