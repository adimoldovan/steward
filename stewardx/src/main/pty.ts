import { createRequire } from 'node:module'
import type { spawn as ptySpawn } from 'node-pty'

export interface PtyLike {
  readonly pid: number
  onData(cb: (data: string) => void): void
  onExit(cb: (event: { exitCode: number }) => void): void
  write(data: string): void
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

/** The only place under src/ that loads node-pty. (verify-pty.mjs also does, deliberately — it exists to prove the native build works.) */
export const defaultSpawn: SpawnPty = (file, args, options) => {
  const pty = nodePtySpawn()(file, args, { cwd: options.cwd, env: options.env, cols: options.cols, rows: options.rows })
  return {
    pid: pty.pid,
    onData: (cb) => pty.onData(cb),
    onExit: (cb) => pty.onExit(cb),
    write: (data) => pty.write(data),
    resize: (cols, rows) => pty.resize(cols, rows),
    kill: () => pty.kill(),
  }
}

const CAP_BYTES = 256 * 1024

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
    this.buffer = this.buffer.slice(start)
  }
}
