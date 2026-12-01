import { createRequire } from 'node:module'
import type { spawn as ptySpawn } from 'node-pty'

export interface PtyLike {
  readonly pid: number
  onData(cb: (data: string) => void): void
  /** node-pty reports a death by signal as `exitCode` 0 plus the `signal`. */
  onExit(cb: (event: { exitCode: number; signal?: number }) => void): void
  write(data: string): void
  /** Writes `data` as one byte per char code rather than as utf-8 text. */
  writeBinary(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
}

export type SpawnPty = (
  file: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; cols: number; rows: number },
) => PtyLike

// esbuild rewrites `import.meta.url` to `__filename` for the CJS bundles, so this resolves from the
// module's own directory in both the shipped app and the unit suite.
const load = createRequire(import.meta.url)

let cachedSpawn: typeof ptySpawn | null = null

/**
 * Loaded on first spawn, not at import: the native binding is built for Electron's ABI, and the
 * unit suite imports this module without ever spawning through it.
 */
function nodePtySpawn(): typeof ptySpawn {
  cachedSpawn ??= (load('node-pty') as typeof import('node-pty')).spawn
  return cachedSpawn
}

/**
 * xterm's X10 mouse reports carry one byte per char code, and a utf-8 encode turns every byte
 * above 127 into two — a click past column 95 would arrive as a click somewhere else plus a
 * stray keystroke. This is the byte-for-byte route.
 */
export function binaryBytes(data: string): Buffer {
  return Buffer.from(data, 'binary')
}

/** The only place under src/ that loads node-pty. (verify-pty.mjs also does, deliberately — it exists to prove the native build works.) */
export const defaultSpawn: SpawnPty = (file, args, options) => {
  const pty = nodePtySpawn()(file, args, { cwd: options.cwd, env: options.env, cols: options.cols, rows: options.rows })
  return {
    pid: pty.pid,
    onData: (cb) => pty.onData(cb),
    onExit: (cb) => pty.onExit(cb),
    write: (data) => pty.write(data),
    // node-pty types `write` as string-only but hands the value straight to a stream, which takes
    // a Buffer as the raw bytes it is.
    writeBinary: (data) => pty.write(binaryBytes(data) as unknown as string),
    resize: (cols, rows) => pty.resize(cols, rows),
    kill: () => pty.kill(),
  }
}

const CAP_BYTES = 256 * 1024
/** How far past the cap a boundary is worth looking for. */
const BOUNDARY_WINDOW = 4096
/**
 * Past this many chunks they are joined into one, so a stream of one-byte echoes cannot hold a string
 * per byte. The join copies the buffer, so it has to stay rare.
 */
const MAX_CHUNKS = 4096

/**
 * Where a replay can start without landing inside an escape sequence: past the next newline, or at
 * the next ESC, whichever comes first. A cut at an arbitrary character can fall between a CSI's
 * introducer and its final byte, and the parameter bytes left behind then render as literal text.
 * Neither boundary can split a surrogate pair — both are single code units below 0x80.
 *
 * Bounded, because a stream can legitimately run for a long time with neither: past the window the
 * plain cut stands, which is no worse than before. This does not restore state the trim dropped —
 * an `ESC[?1049h` that put a full-screen program on the alternate screen is gone whatever the
 * boundary, and the resize the renderer sends after a replay is what repaints it.
 */
function replayBoundary(text: string, start: number): number {
  const limit = Math.min(text.length, start + BOUNDARY_WINDOW)
  for (let index = start; index < limit; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x1b) return index
    if (code === 0x0a) return index + 1
  }
  return start
}

/** UTF-8 bytes of the character at `index`, and how many UTF-16 code units it spans. */
function characterAt(text: string, index: number): { bytes: number; units: number } {
  const code = text.charCodeAt(index)
  if (code < 0x80) return { bytes: 1, units: 1 }
  if (code < 0x800) return { bytes: 2, units: 1 }
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = text.charCodeAt(index + 1)
    if (next >= 0xdc00 && next <= 0xdfff) return { bytes: 4, units: 2 }
  }
  // A lone surrogate encodes as U+FFFD, which is three bytes too.
  return { bytes: 3, units: 1 }
}

/**
 * Bounded replay buffer for a pty's scrollback, since the view is disposed on a workspace switch.
 *
 * Kept as chunks with a running byte count, because `append` runs for every pty chunk and a
 * redrawing TUI sends dozens a second: one string would be re-measured and copied whole each time.
 * The replay boundary is found in `read`, which only runs when a view attaches.
 */
export class OutputBuffer {
  private chunks: string[] = []
  private bytes = 0
  /** The front chunk's bytes, or -1 until measured: a 256 KB front must not be measured per append. */
  private frontBytes = -1
  /** Whether the front was cut, so `read` has to move the start to a replay boundary. */
  private cut = false

  append(data: string): void {
    this.chunks.push(data)
    this.bytes += Buffer.byteLength(data, 'utf8')
    this.trim()
    if (this.chunks.length > MAX_CHUNKS) {
      this.chunks = [this.chunks.join('')]
      this.frontBytes = -1
    }
  }

  read(): string {
    const text = this.chunks.join('')
    return this.cut ? text.slice(replayBoundary(text, 0)) : text
  }

  /** Drops from the front, a whole character at a time, so a trim never splits one. */
  private trim(): void {
    while (this.bytes > CAP_BYTES) {
      this.cut = true
      const front = this.chunks[0]!
      if (this.frontBytes < 0) this.frontBytes = Buffer.byteLength(front, 'utf8')
      if (this.bytes - this.frontBytes >= CAP_BYTES) {
        this.chunks.shift()
        this.bytes -= this.frontBytes
        this.frontBytes = -1
        continue
      }
      let index = 0
      while (this.bytes > CAP_BYTES) {
        const character = characterAt(front, index)
        this.bytes -= character.bytes
        this.frontBytes -= character.bytes
        index += character.units
      }
      this.chunks[0] = front.slice(index)
    }
  }
}
