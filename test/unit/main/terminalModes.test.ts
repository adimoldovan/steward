import { Terminal } from '@xterm/xterm'
import { describe, expect, it } from 'vitest'
import { MODE_RESET } from '../../../src/main/terminalModes.ts'

/**
 * The only tests that can say whether `MODE_RESET` does anything: a `SessionManager` test proves
 * the string reaches the buffer and the view, and would pass just as well for `'x'`.
 *
 * Small on purpose. Five rows is a screenful, so a cursor sent to the top of the viewport — which
 * is what an unpaired `ESC[?1049l` does — is a clobbered line rather than a subtle one.
 */
function terminal(): Terminal {
  return new Terminal({ allowProposedApi: false, cols: 40, rows: 5, scrollback: 100 })
}

/** xterm parses asynchronously; its own `write` callback is the only join. */
function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve))
}

function line(term: Terminal, row: number): string {
  return term.buffer.active.getLine(row)?.translateToString(true) ?? ''
}

/** What the reader can see, oldest first, blank lines dropped. */
function lines(term: Terminal): string[] {
  const all: string[] = []
  for (let row = 0; row < term.buffer.active.length; row += 1) {
    const text = line(term, row)
    if (text !== '') all.push(text)
  }
  return all
}

/** The one piece of mouse state xterm keeps off its public `modes`: the report encoding. */
function encoding(term: Terminal): string {
  return (term as unknown as { _core: { coreMouseService: { activeEncoding: string } } })._core.coreMouseService
    .activeEncoding
}

/** Every mode xterm reports, at xterm's own defaults. */
const DEFAULTS = {
  applicationCursorKeysMode: false,
  applicationKeypadMode: false,
  bracketedPasteMode: false,
  insertMode: false,
  mouseTrackingMode: 'none',
  originMode: false,
  reverseWraparoundMode: false,
  sendFocusMode: false,
  synchronizedOutputMode: false,
  wraparoundMode: true,
}

describe('MODE_RESET', () => {
  it('turns off the mouse, focus reporting and bracketed paste', async () => {
    const term = terminal()
    // Application cursor keys and the origin mode ride along to hold the soft reset's half of the
    // work, which no other test here would notice.
    await write(term, '\u001b[?1000h\u001b[?1002h\u001b[?1003h\u001b[?1006h\u001b[?1004h\u001b[?2004h\u001b[?1h\u001b[?6h')
    expect(term.modes.mouseTrackingMode).toBe('any')
    expect(encoding(term)).toBe('SGR')

    await write(term, MODE_RESET)

    expect(term.modes).toEqual(DEFAULTS)
    expect(encoding(term)).toBe('DEFAULT')
    term.dispose()
  })

  it('sends nothing back to the pty', async () => {
    const term = terminal()
    const sent: string[] = []
    term.onData((data) => sent.push(data))
    // X10 mouse reports leave by the other door, which the renderer forwards just the same.
    term.onBinary((data) => sent.push(data))

    await write(term, MODE_RESET)

    // The renderer drops xterm's replies only while it parses a replay, and a respawn's reset
    // reaches a mounted pane live — so a sequence xterm answered would type its answer into the
    // new shell, which is issue #102 again. `ESC[6n` is the positive control: a listener that was
    // never wired would read the same as one with nothing to report.
    expect(sent).toEqual([])
    await write(term, '\u001b[6n')
    expect(sent).toHaveLength(1)
    term.dispose()
  })

  it('leaves the replayed scrollback alone, so the new session prints after it', async () => {
    const term = terminal()
    for (let index = 1; index <= 8; index += 1) await write(term, `line ${index}\r\n`)
    await write(term, 'dead prompt $ ')
    const before = lines(term)

    await write(term, MODE_RESET)
    await write(term, 'new shell $ ')

    expect(lines(term)).toEqual([...before.slice(0, -1), 'dead prompt $ new shell $ '])
    term.dispose()
  })

  it('comes back from the alternate screen a dead full-screen program was drawing on', async () => {
    const term = terminal()
    await write(term, 'line one\r\nline two\r\n$ vim\r\n')
    // What a full-screen program does on startup, and what it left behind when its session died.
    await write(term, '\u001b[?1049h\u001b[2J\u001b[HVIM — a whole screen')
    expect(line(term, 0)).toContain('VIM')

    await write(term, MODE_RESET)
    await write(term, 'new shell $ ')

    expect(lines(term)).toEqual(['line one', 'line two', '$ vim', 'new shell $ '])
    term.dispose()
  })
})
