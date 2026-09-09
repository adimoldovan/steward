import { Terminal } from '@xterm/xterm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TerminalPaneView } from '../../src/renderer/terminalPane.ts'
import type { SessionKey } from '../../src/shared/session.ts'
import { sessionKey } from '../../src/shared/session.ts'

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
})
