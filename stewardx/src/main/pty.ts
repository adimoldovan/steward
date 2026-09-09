import { createRequire } from 'node:module'
import type { spawn as ptySpawn } from 'node-pty'

export interface PtyLike {
  readonly pid: number
  onData(cb: (data: string) => void): void
  onExit(cb: (event: { exitCode: number }) => void): void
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

/**
 * Bounded replay buffer for a pty's scrollback. Steward keeps a retained NSView instead;
 * StewardX disposes the view, so this is what replaces it.
 */
export class OutputBuffer {
  private buffer = ''

  append(data: string): void {
    this.buffer += data
    this.trim()
  }

  read(): string {
    return this.buffer
  }

  /** Drops from the front, in surrogate-pair-sized steps, so a trim never splits a character. */
  private trim(): void {
    let bytes = Buffer.byteLength(this.buffer, 'utf8')
    if (bytes <= CAP_BYTES) return

    let start = 0
    while (bytes > CAP_BYTES) {
      const code = this.buffer.charCodeAt(start)
      const isHighSurrogate = code >= 0xd800 && code <= 0xdbff
      const charLength = isHighSurrogate ? 2 : 1
      const chunk = this.buffer.slice(start, start + charLength)
      bytes -= Buffer.byteLength(chunk, 'utf8')
      start += charLength
    }
    this.buffer = this.buffer.slice(replayBoundary(this.buffer, start))
  }
}
