import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { h, type View } from './dom.ts'
import type { SessionKey } from '../shared/session.ts'

const EXIT_NOTICE = '\r\n[process exited — press ⏎ to restart]\r\n'
/** ESC then CR. */
const SHIFT_RETURN = '\x1b\r'

function themeValue(name: string): string | undefined {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value === '' ? undefined : value
}

/** One xterm view over one pty. The pty outlives it: this is the half that gets thrown away. */
export class TerminalPaneView implements View {
  readonly el: HTMLElement
  private readonly term: Terminal
  private readonly fit = new FitAddon()
  private readonly observer: ResizeObserver
  private readonly disposers: Array<() => void> = []
  private frame: number | null = null
  private exited = false
  private disposed = false

  constructor(private readonly key: SessionKey) {
    this.el = h('div', { class: 'terminal-pane' })
    this.term = new Terminal({
      allowProposedApi: false,
      scrollback: 5000,
      fontFamily: themeValue('--vscode-editor-font-family'),
      theme: {
        background: themeValue('--vscode-terminal-background'),
        foreground: themeValue('--vscode-terminal-foreground'),
        cursor: themeValue('--vscode-terminal-foreground'),
      },
    })
    this.term.loadAddon(this.fit)
    this.term.onData(this.onInput)
    this.term.onBinary(this.onBinary)
    this.term.attachCustomKeyEventHandler(this.onKeyEvent)
    this.observer = new ResizeObserver(() => this.scheduleFit())
  }

  /** Call once the element is in the document: xterm needs a laid-out container to measure a cell. */
  mount(): void {
    this.term.open(this.el)
    this.observer.observe(this.el)
  }

  /** Call once the session exists: replays what the pty has already printed, then follows it live. */
  async start(): Promise<void> {
    const { buffered, alive } = await window.stewardx.terminals.attach(this.key)
    if (this.disposed) return
    if (buffered !== '') this.term.write(buffered)
    const offData = window.stewardx.terminals.onData((key, data) => {
      if (key === this.key) this.term.write(data)
    })
    const offExit = window.stewardx.terminals.onExit((key) => {
      if (key === this.key) this.markExited()
    })
    this.disposers.push(offData, offExit)
    // A pane whose pre-flight failed is never re-spawned by `open` (survey §1), so the restart
    // affordance has to be reachable from a pty that never existed, not only from one that died.
    if (!alive) this.markExited()
    // The replayed buffer can leave a full-screen program mid-repaint; SIGWINCH is what redraws it.
    this.fitNow()
  }

  focus(): void {
    this.term.focus()
  }

  private readonly onInput = (data: string): void => {
    if (this.exited) {
      if (data === '\r') void this.restart()
      return
    }
    window.stewardx.terminals.write(this.key, data)
  }

  /**
   * X10 mouse reports come out here rather than on `onData`. A byte above 127 — a click past
   * column 95 — is utf-8 encoded by the main-side write and lands wrong; SGR mode, which every
   * program that matters here negotiates, is pure ASCII and takes the `onData` path.
   */
  private readonly onBinary = (data: string): void => {
    if (!this.exited) window.stewardx.terminals.write(this.key, data)
  }

  /** Claude Code reads ESC-then-CR as "newline, don't submit"; nothing else produces one. */
  private readonly onKeyEvent = (event: KeyboardEvent): boolean => {
    if (event.type !== 'keydown' || event.key !== 'Enter') return true
    if (!event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return true
    // xterm returns from its key handler before cancelling the event, so an un-prevented keydown
    // still produces the keypress it would have swallowed — and that keypress submits the prompt.
    event.preventDefault()
    if (!this.exited) window.stewardx.terminals.write(this.key, SHIFT_RETURN)
    return false
  }

  private markExited(): void {
    if (this.exited) return
    this.exited = true
    this.term.write(EXIT_NOTICE)
  }

  private async restart(): Promise<void> {
    this.exited = false
    await window.stewardx.terminals.restart(this.key)
    if (this.disposed) return
    this.fitNow()
  }

  private scheduleFit(): void {
    if (this.frame !== null) return
    this.frame = requestAnimationFrame(() => {
      this.frame = null
      if (!this.disposed) this.fitNow()
    })
  }

  private fitNow(): void {
    const { width, height } = this.el.getBoundingClientRect()
    if (width === 0 || height === 0) return
    this.fit.fit()
    window.stewardx.terminals.resize(this.key, this.term.cols, this.term.rows)
  }

  dispose(): void {
    this.disposed = true
    if (this.frame !== null) cancelAnimationFrame(this.frame)
    this.observer.disconnect()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.term.dispose()
    this.el.remove()
  }
}
