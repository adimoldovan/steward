import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { copyToClipboard as defaultCopyToClipboard } from './clipboard.ts'
import { h, themeValue, type View } from './dom.ts'
import { parseSessionKey, type SessionKey } from '../shared/session.ts'

/** xterm's palette, read back out of the theme — all sixteen slots, none left to chance. */
function terminalTheme(): NonNullable<ConstructorParameters<typeof Terminal>[0]>['theme'] {
  return {
    background: themeValue('--bg-terminal'),
    foreground: themeValue('--fg'),
    cursor: themeValue('--accent'),
    cursorAccent: themeValue('--bg-terminal'),
    selectionBackground: themeValue('--selection'),
    black: themeValue('--term-black'),
    red: themeValue('--term-red'),
    green: themeValue('--term-green'),
    yellow: themeValue('--term-yellow'),
    blue: themeValue('--term-blue'),
    magenta: themeValue('--term-magenta'),
    cyan: themeValue('--term-cyan'),
    white: themeValue('--term-white'),
    brightBlack: themeValue('--term-bright-black'),
    brightRed: themeValue('--term-bright-red'),
    brightGreen: themeValue('--term-bright-green'),
    brightYellow: themeValue('--term-bright-yellow'),
    brightBlue: themeValue('--term-bright-blue'),
    brightMagenta: themeValue('--term-bright-magenta'),
    brightCyan: themeValue('--term-bright-cyan'),
    brightWhite: themeValue('--term-bright-white'),
  }
}

const EXIT_NOTICE = '\r\n[process exited — press ⏎ to restart]\r\n'
/** ESC then CR. */
const SHIFT_RETURN = '\x1b\r'
/**
 * How long a replayed pane stays one row short. Node reads the size when its loop gets to the
 * signal, not when the signal lands, so a restore it has not read yet makes both resizes invisible.
 * A guess: a Claude Code loop busy for longer misses the repaint.
 */
const REPAINT_SHRINK_MS = 100

function paneLabel(key: SessionKey): string {
  const parsed = parseSessionKey(key)
  if (parsed === null) return 'Terminal'
  if ('command' in parsed) return `${parsed.command} command`
  return parsed.pane === 'claude' ? 'Claude' : 'Shell'
}

/** One xterm view over one pty. The pty outlives it: this is the half that gets thrown away. */
export class TerminalPaneView implements View {
  readonly el: HTMLElement
  private readonly term: Terminal
  private readonly fit = new FitAddon()
  private readonly observer: ResizeObserver
  private readonly disposers: Array<() => void> = []
  private frame: number | null = null
  private repaintTimer: ReturnType<typeof setTimeout> | null = null
  private exited = false
  private restarting = false
  private replaying = 0
  private repaintOnFit = false
  private disposed = false

  constructor(
    private readonly key: SessionKey,
    private readonly copyToClipboard: (text: string) => void = defaultCopyToClipboard,
    /** A keystroke or paste of the reader's own. Not `onData`, which also carries mouse and focus
     *  reports and xterm's replies to device queries, none of which is typing. `data` is the key's
     *  text, and empty for a paste or a composition. */
    private readonly onTyped: (data: string) => void = () => {},
    /** A ⏎ in the dead pane respawned it. */
    private readonly onRestarted: () => void = () => {},
  ) {
    this.el = h('div', { class: 'terminal-pane', role: 'region', 'aria-label': paneLabel(key) })
    this.term = new Terminal({
      allowProposedApi: false,
      scrollback: 5000,
      // Without this, xterm's `shouldForceSelection` has no macOS branch that can fire, so any
      // program that turns mouse tracking on (vim with `set mouse=a`, tmux, htop, less, Claude
      // Code) takes the drag and the text cannot be selected at all. Mouse reporting stays on;
      // ⌥-drag is the reader's way past it.
      macOptionClickForcesSelection: true,
      // The hollow cursor in the unfocused pane is the only mark of which pane has focus.
      cursorInactiveStyle: 'outline',
      fontFamily: themeValue('--font-mono'),
      // xterm's own default is 15px. This matches the Monaco editor beside it.
      fontSize: 12,
      theme: terminalTheme(),
      // xterm's default asks with `confirm()` and then calls `window.open`, which the main window
      // denies. xterm passes only http and https links here. The tooltip shows the real target,
      // because the program that printed the link chose its text.
      linkHandler: {
        // xterm activates on any button's mouseup over the link, a drag that selected text included.
        activate: (event, uri) => {
          if (event.button !== 0 || this.term.hasSelection()) return
          window.steward.external.openPreviewLink(uri)
        },
        hover: (_event, uri) => (this.el.title = new URL(uri).href),
        leave: () => this.el.removeAttribute('title'),
      },
    })
    this.term.loadAddon(this.fit)
    this.term.onData(this.onInput)
    this.term.onKey(({ key }) => this.onUserInput(key))
    this.el.addEventListener('paste', () => this.onUserInput(), true)
    // An IME's or a dead key's text is sent without an `onKey`.
    this.el.addEventListener('compositionend', () => this.onUserInput(), true)
    this.term.onBinary(this.onBinary)
    this.term.attachCustomKeyEventHandler(this.onKeyEvent)
    const selection = this.term.onSelectionChange(() => this.copySelection())
    this.disposers.push(() => selection.dispose())
    const osc52 = this.term.parser.registerOscHandler(52, this.onClipboardWrite)
    this.disposers.push(() => osc52.dispose())
    this.observer = new ResizeObserver(() => this.scheduleFit())
  }

  /** Call once the element is in the document: xterm needs a laid-out container to measure a cell. */
  mount(): void {
    this.term.open(this.el)
    if (!window.steward.terminals.domRenderer) this.useWebgl()
    this.observer.observe(this.el)
  }

  /**
   * The DOM renderer rebuilds row elements on every redraw, and Claude Code redraws its status line
   * many times a second, so every one of those cost a Chromium style, layout and paint pass. Without
   * WebGL, or once its context is lost, xterm falls back to the DOM renderer.
   */
  private useWebgl(): void {
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => webgl.dispose())
      this.term.loadAddon(webgl)
    } catch (error) {
      console.warn('WebGL terminal renderer unavailable, using the DOM renderer', error)
    }
  }

  /** Call once the session exists: replays what the pty has already printed, then follows it live. */
  async start(): Promise<void> {
    // Subscribed before the snapshot is asked for, so a chunk emitted while the reply is in flight
    // reaches a listener instead of nobody. Held rather than written, because it belongs after the
    // replay. The two never overlap: `SessionManager.attach` adds the key and reads the buffer in
    // one synchronous turn, and `pty.onData` buffers before it forwards, so a chunk is in the
    // snapshot or in the hold and never in both.
    let held: string | null = ''
    let heldExit = false
    const offData = window.steward.terminals.onData((key, data) => {
      if (key !== this.key) return
      if (held === null) this.term.write(data)
      else held += data
    })
    const offExit = window.steward.terminals.onExit((key) => {
      if (key !== this.key) return
      // The notice belongs after the replay, not on top of it.
      if (held === null) this.markExited()
      else heldExit = true
    })
    this.disposers.push(offData, offExit)

    let snapshot: { buffered: string; alive: boolean } | null = null
    try {
      snapshot = await window.steward.terminals.attach(this.key)
    } catch (error) {
      console.warn('Failed to attach a terminal pane', error)
    }
    if (this.disposed) return
    // Released whatever happened: a hold that is never let go swallows the pane's output for good.
    const heldText = held ?? ''
    held = null
    if (snapshot === null) {
      if (heldText !== '') this.term.write(heldText)
      if (heldExit) this.markExited()
      return
    }
    if (snapshot.buffered !== '') this.writeReplayed(snapshot.buffered)
    // Not replayed: the held chunks came from the pty that is running now, so a query in them has a
    // program waiting on the answer. The write buffer is FIFO, so this still lands after the replay.
    if (heldText !== '') this.term.write(heldText)
    // A pane whose pre-flight failed is not re-spawned by `open` while its sibling runs, so the restart
    // affordance has to be reachable from a pty that never existed, not only from one that died.
    if (!snapshot.alive || heldExit) this.markExited()
    // The replayed buffer can leave a full-screen program mid-repaint; SIGWINCH is what redraws it.
    this.repaintOnFit = snapshot.buffered !== ''
    this.fitNow()
  }

  /**
   * xterm answers device queries (`ESC[c`, `ESC[5n`, `ESC[6n`, and the OSC colour ones) by writing
   * the reply back as input. Replayed scrollback carries the queries a past session asked, and the
   * program that asked is gone — so the reply lands in whatever line editor is running now, which
   * is how `claude --continue` got typed as `1;2cclaude --continue`. Replies to live output are
   * timely and go through; replies parsed out of a replay are dropped.
   *
   * The price is that a keystroke made while the replay parses is dropped too, since xterm offers
   * no way to tell its own reply from a key. The window is the tens of milliseconds xterm takes
   * over a snapshot, which is capped at 256 KB. Filtering by sequence instead would be a list of
   * every query xterm can answer, and a query missing from it is this bug again.
   */
  private writeReplayed(data: string): void {
    this.replaying += 1
    try {
      this.term.write(data, () => {
        this.replaying -= 1
      })
    } catch (error) {
      // A `write` that throws never runs its callback, and a counter left standing deadens the
      // pane's input for good.
      this.replaying -= 1
      console.warn('Failed to replay a terminal buffer', error)
    }
  }

  focus(): void {
    this.term.focus()
  }

  private readonly onInput = (data: string): void => {
    if (this.exited) {
      if (data === '\r') void this.restart()
      return
    }
    // Below the exit branch on purpose: no reply xterm makes is a bare CR, so a dead pane can
    // still be restarted while its replay parses.
    if (this.replaying > 0) return
    window.steward.terminals.write(this.key, data)
  }

  private readonly onUserInput = (data = ''): void => {
    if (this.replaying === 0) this.onTyped(data)
  }

  /** X10 mouse reports come out here rather than on `onData`, as bytes rather than text. */
  private readonly onBinary = (data: string): void => {
    if (!this.exited) window.steward.terminals.writeBinary(this.key, data)
  }

  /** Claude Code reads ESC-then-CR as "newline, don't submit"; nothing else produces one. */
  private readonly onKeyEvent = (event: KeyboardEvent): boolean => {
    if (event.type !== 'keydown' || event.key !== 'Enter') return true
    if (!event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return true
    // xterm returns from its key handler before cancelling the event, so an un-prevented keydown
    // still produces the keypress it would have swallowed — and that keypress submits the prompt.
    event.preventDefault()
    this.onUserInput(SHIFT_RETURN)
    if (!this.exited) window.steward.terminals.write(this.key, SHIFT_RETURN)
    return false
  }

  /**
   * xterm has no "selection finished" event, so this fires repeatedly through a drag and each
   * firing copies the selection so far — which keeps the clipboard matching what is on screen.
   */
  private copySelection(): void {
    const text = this.term.getSelection()
    // Clearing a selection fires this too, with nothing selected. Writing that would wipe the
    // clipboard on a stray click in the pane.
    if (text === '') return
    this.copyToClipboard(text)
  }

  /**
   * OSC 52 (`ESC ] 52 ; c ; <base64> BEL`) is how a program with no pasteboard of its own copies.
   * Claude Code in an OrbStack VM or over ssh does its own mouse selection and sends one, where on
   * the Mac it would run `pbcopy`. A replayed one is a past copy, and pasting it now would
   * overwrite whatever the reader copied since. An empty one would wipe the clipboard.
   */
  private readonly onClipboardWrite = (data: string): boolean => {
    const encoded = data.slice(data.indexOf(';') + 1)
    if (this.replaying > 0 || encoded === '') return true
    try {
      const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
      this.copyToClipboard(new TextDecoder().decode(bytes))
    } catch {
      // Not base64, which includes a read (`?`). A read is never answered: the pane would hand the
      // clipboard to whatever runs in it.
    }
    return true
  }

  private markExited(): void {
    if (this.exited) return
    this.exited = true
    this.term.write(EXIT_NOTICE)
  }

  /**
   * `exited` is cleared only once the pty is back, so keystrokes in between cannot vanish into a
   * dead pane — and a restart that fails its pre-flight again (an unmounted volume) leaves the
   * pane exited, with the notice repeated, rather than inert.
   */
  private async restart(): Promise<void> {
    if (this.restarting) return
    this.restarting = true
    let alive = false
    try {
      alive = await window.steward.terminals.restart(this.key)
    } catch (error) {
      console.warn('Failed to restart a terminal pane', error)
    } finally {
      // In a `finally`: a guard left standing by a rejection is the inert pane this key exists to
      // avoid.
      this.restarting = false
    }
    if (this.disposed) return
    if (!alive) {
      this.term.write(EXIT_NOTICE)
      return
    }
    this.exited = false
    this.onRestarted()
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
    // Any other fit inside the shrink would restore the size early; the timer's own fit sends it.
    if (this.repaintTimer !== null) return
    const { cols, rows } = this.term
    // The kernel sends SIGWINCH only when the size changes, and a re-selected pane is usually the
    // size it was, so a replay is repaired through a size it is not.
    if (this.repaintOnFit && rows > 1) {
      this.repaintOnFit = false
      window.steward.terminals.resize(this.key, cols, rows - 1)
      this.repaintTimer = setTimeout(() => {
        this.repaintTimer = null
        if (!this.disposed) this.fitNow()
      }, REPAINT_SHRINK_MS)
      return
    }
    this.repaintOnFit = false
    window.steward.terminals.resize(this.key, cols, rows)
  }

  dispose(): void {
    this.disposed = true
    // Main-side too, not only the local listener: an unattached key's output is never forwarded.
    window.steward.terminals.detach(this.key)
    if (this.frame !== null) cancelAnimationFrame(this.frame)
    if (this.repaintTimer !== null) clearTimeout(this.repaintTimer)
    this.observer.disconnect()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.term.dispose()
    this.el.remove()
  }
}
