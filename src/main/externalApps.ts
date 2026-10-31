import { spawn as nodeSpawn } from 'node:child_process'
import { singleQuoted } from '../shared/shellQuoting.ts'
import { stripTerminalEscapes } from './cli.ts'

/**
 * The "jump out to another app" bridges (the Swift app's `ExternalApps.swift`), ported onto the sidebar
 * row menu. Split the same way: pure command builders below, the
 * side-effecting launcher at the bottom. Never routed through `runGit`/the activity log — these
 * pass no attribution directory, so a port that logged them would file every VS Code launch under
 * whatever workspace happened to be active.
 */
export interface LaunchCommand {
  readonly file: string
  readonly args: readonly string[]
}

/**
 * Runs through the user's **login interactive** shell (`-l -i`): a GUI-launched app inherits only
 * a minimal PATH that excludes the `/usr/local/bin/code` symlink VS Code installs.
 */
export function vscodeCommand(directory: string, shell: string): LaunchCommand {
  return { file: shell, args: ['-l', '-i', '-c', `code ${singleQuoted(directory)}`] }
}

/** `open -a iTerm <dir>` — no shell, no PATH; `open` resolves the app through LaunchServices. */
export function itermCommand(directory: string): LaunchCommand {
  return { file: '/usr/bin/open', args: ['-a', 'iTerm', directory] }
}

/**
 * Straight ASCII apostrophe — `ExternalApps.swift`'s own spelling, not `FileOperations.swift`'s
 * typographic one. Escapes are stripped because a `-l -i` shell's `.zshrc` can colour its errors.
 */
export function failureMessage(action: string, stderr: string, exitCode: number): string {
  const trimmed = stripTerminalEscapes(stderr).trim()
  const detail = trimmed === '' ? `exit code ${exitCode}` : trimmed
  return `Couldn't ${action}: ${detail}`
}

export type Spawn = typeof nodeSpawn

const LAUNCH_TIMEOUT_MS = 20_000

function launch(command: LaunchCommand, action: string, spawnFn: Spawn): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const child = spawnFn(command.file, [...command.args], { stdio: ['ignore', 'ignore', 'pipe'] })
    const stderrChunks: Buffer[] = []

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve(`Couldn't ${action}: it didn't respond within ${LAUNCH_TIMEOUT_MS / 1000} seconds.`)
    }, LAUNCH_TIMEOUT_MS)

    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(`Couldn't ${action}: ${error.message}`)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) {
        resolve(null)
        return
      }
      // `code` is `null` when the child died on a signal rather than exiting — never a plain
      // exit-code fallback here, or a signal kill reads as "exit code 0" (a false success).
      if (code === null) {
        resolve(`Couldn't ${action}: it exited without a status.`)
        return
      }
      resolve(failureMessage(action, Buffer.concat(stderrChunks).toString('utf8'), code))
    })
  })
}

/** `nil` on success, else a message for the caller to surface. `shell` defaults to `$SHELL`, then `/bin/zsh`. */
export function openInVSCode(
  directory: string,
  spawnFn: Spawn = nodeSpawn,
  shell: string = process.env.SHELL ?? '/bin/zsh',
): Promise<string | null> {
  return launch(vscodeCommand(directory, shell), 'open VS Code', spawnFn)
}

export function openInITerm(directory: string, spawnFn: Spawn = nodeSpawn): Promise<string | null> {
  return launch(itermCommand(directory), 'open iTerm2', spawnFn)
}

const OPENABLE_SCHEMES = new Set(['http:', 'https:'])

/**
 * Defense-in-depth against a `file://` or custom scheme arriving from decoded CLI output — the
 * only caller today builds its own `https://` URL, but the check stays anyway. `.toLowerCase()`
 * is redundant with WHATWG `URL`, which already lowercases `protocol`.
 */
export function isOpenableWebURL(url: string): boolean {
  try {
    return OPENABLE_SCHEMES.has(new URL(url).protocol.toLowerCase())
  } catch {
    return false
  }
}

/**
 * A rejected scheme is silently ignored — there is no sensible UI for "this link looks unsafe".
 * `openExternal` can reject (no handler registered for the URL); caught and warned, the same as
 * `copyToClipboard`'s rejection handling, rather than left as an unhandled rejection.
 */
export function openWebURL(url: string, openExternal: (url: string) => Promise<void>): void {
  if (!isOpenableWebURL(url)) return
  openExternal(url).catch((error: unknown) => {
    console.warn(`Could not open ${url}`, error)
  })
}
