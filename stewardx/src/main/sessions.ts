import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolveClaudeCommand } from '../shared/claudeCommand.ts'
import { rooted, vmWorkspaceRoot } from '../shared/remoteShell.ts'
import type { PaneKind, SessionKey, TerminalState } from '../shared/session.ts'
import { parseSessionKey, sessionKey } from '../shared/session.ts'
import type { Workspace } from '../shared/workspace.ts'
import { expandTilde } from '../shared/workspace.ts'
import { ensureSpace, hasSpace, hasStoredSession, hasTranscript, installHook, liveSessionID } from './claudeSpaces.ts'
import type { PtyLike, SpawnPty } from './pty.ts'
import { defaultSpawn, OutputBuffer } from './pty.ts'

const PANES: readonly PaneKind[] = ['claude', 'shell']
const BEL = '\u0007'

/**
 * A background-spawned session is never resized until someone looks at it, so a degenerate size
 * would leave `claude` wrapping at two columns for as long as the pane stays unwatched (survey §8.2).
 */
const INITIAL_COLS = 120
const INITIAL_ROWS = 30

/**
 * The claude pane's command line, resolved fresh on every spawn — that is what lets a session
 * started on the first run resume on the next one (survey §8.4).
 */
export function claudeCommandLine(workspace: Workspace, cwd: string): string {
  const claudeBase = workspace.claudeCommand ?? 'claude'
  const remote = workspace.remoteCommand
  const vmRoot = remote === null ? null : vmWorkspaceRoot(cwd)
  const base =
    remote === null ? claudeBase : vmRoot === null ? `${remote} ${claudeBase}` : rooted(claudeBase, remote, vmRoot)

  if (workspace.plainWorktree) ensureSpace(workspace.id, randomUUID())
  const isSpace = hasSpace(workspace.id)
  const live = isSpace ? liveSessionID(workspace.id) : null
  const space = isSpace ? { id: workspace.id, liveSessionID: live, settingsPath: installHook() } : null

  return resolveClaudeCommand(base, space, {
    hasTranscript: live !== null && hasTranscript(cwd, live),
    hasStoredSession: hasStoredSession(cwd),
    freshSessionID: randomUUID(),
  })
}

/**
 * What the shell pane types into its local login shell, or null when nothing is typed. Not
 * `RemoteShell.command`'s bare fallback: that would let `${SHELL}` expand on the Mac (survey §8.24).
 */
export function shellCommandLine(workspace: Workspace, cwd: string): string | null {
  const remote = workspace.remoteCommand
  if (remote === null) return null
  const vmRoot = vmWorkspaceRoot(cwd)
  return vmRoot === null ? remote : rooted('"${SHELL:-/bin/sh}" -l', remote, vmRoot)
}

interface Pane {
  readonly buffer: OutputBuffer
  pty: PtyLike | null
  /** Bumped on every spawn, so a late exit from a killed pty can't clobber its replacement. */
  generation: number
  sawOutput: boolean
}

interface Session {
  workspace: Workspace
  readonly cwd: string
  readonly panes: Record<PaneKind, Pane>
}

function newPane(): Pane {
  return { buffer: new OutputBuffer(), pty: null, generation: 0, sawOutput: false }
}

/** Both lists are duplicate-free, so equal length plus containment means equal sets. */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const members = new Set(b)
  return a.every((value) => members.has(value))
}

/** node-pty throws on a non-finite or non-positive dimension. */
function isDimension(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Owns every pty. Keyed by workspace id, never by path: two workspaces may share a path (plain
 * worktrees) and must still get independent sessions (survey §1).
 */
export class SessionManager {
  private readonly sessions = new Map<string, Session>()
  private readonly attention = new Set<string>()
  private foreground: string | null = null
  private published: TerminalState = { running: [], attention: [] }
  private dataListener: ((key: SessionKey, data: string) => void) | null = null
  private exitListener: ((key: SessionKey, exitCode: number) => void) | null = null

  constructor(
    private readonly spawn: SpawnPty = defaultSpawn,
    private readonly publish: (state: TerminalState) => void,
  ) {}

  onData(listener: (key: SessionKey, data: string) => void): void {
    this.dataListener = listener
  }

  onExit(listener: (key: SessionKey, exitCode: number) => void): void {
    this.exitListener = listener
  }

  /** Idempotent: the first call spawns both panes, later calls return the same session. */
  open(workspace: Workspace): void {
    if (this.sessions.has(workspace.id)) return
    const session: Session = {
      workspace,
      cwd: expandTilde(workspace.path, homedir()),
      panes: { claude: newPane(), shell: newPane() },
    }
    this.sessions.set(workspace.id, session)
    for (const pane of PANES) this.spawnPane(session, pane)
    this.publishIfChanged()
  }

  attach(key: SessionKey): { buffered: string; alive: boolean } {
    const pane = this.pane(key)
    if (pane === null) return { buffered: '', alive: false }
    return { buffered: pane.buffer.read(), alive: pane.pty !== null }
  }

  write(key: SessionKey, data: string): void {
    if (typeof data !== 'string') return
    this.pane(key)?.pty?.write(data)
  }

  /** For payloads that are bytes rather than text — xterm's X10 mouse reports. */
  writeBinary(key: SessionKey, data: string): void {
    if (typeof data !== 'string') return
    this.pane(key)?.pty?.writeBinary(data)
  }

  resize(key: SessionKey, cols: number, rows: number): void {
    if (!isDimension(cols) || !isDimension(rows)) return
    this.pane(key)?.pty?.resize(cols, rows)
  }

  /** Returns whether the pane came back alive: a spawn whose pre-flight fails leaves it dead. */
  restart(key: SessionKey): boolean {
    const parsed = parseSessionKey(key)
    if (parsed === null) return false
    const session = this.sessions.get(parsed.workspaceID)
    if (session === undefined) return false
    this.killPane(session.panes[parsed.pane])
    this.spawnPane(session, parsed.pane)
    this.publishIfChanged()
    return session.panes[parsed.pane].pty !== null
  }

  /** Kills both panes and drops the entry — the delete path, not the idle path. */
  evict(workspaceID: string): void {
    const session = this.sessions.get(workspaceID)
    if (session === undefined) return
    for (const pane of PANES) this.killPane(session.panes[pane])
    this.sessions.delete(workspaceID)
    this.attention.delete(workspaceID)
    this.publishIfChanged()
  }

  setForeground(workspaceID: string | null): void {
    this.foreground = workspaceID
    if (workspaceID !== null) this.attention.delete(workspaceID)
    this.publishIfChanged()
  }

  state(): TerminalState {
    const running: string[] = []
    for (const [id, session] of this.sessions) {
      if (PANES.some((pane) => session.panes[pane].pty !== null)) running.push(id)
    }
    return { running, attention: [...this.attention] }
  }

  disposeAll(): void {
    for (const session of this.sessions.values()) {
      for (const pane of PANES) this.killPane(session.panes[pane])
    }
    this.sessions.clear()
    this.attention.clear()
  }

  private pane(key: SessionKey): Pane | null {
    const parsed = parseSessionKey(key)
    if (parsed === null) return null
    return this.sessions.get(parsed.workspaceID)?.panes[parsed.pane] ?? null
  }

  private spawnPane(session: Session, kind: PaneKind): void {
    const pane = session.panes[kind]
    const generation = ++pane.generation
    pane.sawOutput = false
    const key = sessionKey(session.workspace.id, kind)

    if (!isDirectory(session.cwd)) {
      this.reportFailure(pane, key, `Workspace path is not an existing directory: ${session.cwd}`)
      return
    }

    const command =
      kind === 'claude'
        ? claudeCommandLine(session.workspace, session.cwd)
        : shellCommandLine(session.workspace, session.cwd)

    let pty: PtyLike
    try {
      pty = this.spawn(process.env.SHELL ?? '/bin/zsh', ['-l', '-i'], {
        cwd: session.cwd,
        env: paneEnvironment(),
        cols: INITIAL_COLS,
        rows: INITIAL_ROWS,
      })
    } catch (error) {
      this.reportFailure(pane, key, error instanceof Error ? error.message : String(error))
      return
    }
    pane.pty = pty
    // A child that prints an error and exits still has that output delivered; what a dead pane must
    // not do is take the auto-run line or ring the sidebar.
    let exited = false

    pty.onData((data) => {
      if (pane.generation !== generation) return
      pane.buffer.append(data)
      this.dataListener?.(key, data)
      if (exited) return
      if (kind === 'claude' && data.includes(BEL)) this.flagAttention(session.workspace.id)
      if (pane.sawOutput) return
      // No "process launched" callback exists, so first output stands in for "the shell can take
      // input"; writing earlier races shell startup (survey §8.3).
      pane.sawOutput = true
      if (command !== null) pty.write(`${command}\n`)
    })

    pty.onExit(({ exitCode }) => {
      if (pane.generation !== generation || exited) return
      exited = true
      pane.pty = null
      this.exitListener?.(key, exitCode)
      this.publishIfChanged()
    })
  }

  /** A pane that never spawned shows why in its own content, so a renderer already attached is not left blank. */
  private reportFailure(pane: Pane, key: SessionKey, message: string): void {
    const text = `${message}\r\n`
    pane.buffer.append(text)
    this.dataListener?.(key, text)
  }

  /** An explicit kill may deliver no exit event, so the pane is marked dead here rather than in the callback. */
  private killPane(pane: Pane): void {
    const pty = pane.pty
    pane.pty = null
    pane.generation += 1
    if (pty !== null) pty.kill()
  }

  private flagAttention(workspaceID: string): void {
    if (workspaceID === this.foreground || this.attention.has(workspaceID)) return
    this.attention.add(workspaceID)
    this.publishIfChanged()
  }

  private publishIfChanged(): void {
    const state = this.state()
    if (sameSet(state.running, this.published.running) && sameSet(state.attention, this.published.attention)) return
    this.published = state
    this.publish(state)
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * `PATH` is inherited rather than rebuilt: Steward passes none and lets the login shell build it,
 * and `-l` does the same job here. `STEWARDX_SPACE_ID` is deliberately absent — like Steward it is
 * a shell assignment typed into the pty as part of the claude command line (survey §8.5).
 */
function paneEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined) env[name] = value
  }
  delete env['ELECTRON_RUN_AS_NODE']
  env['TERM'] = 'xterm-256color'
  env['COLORTERM'] = 'truecolor'
  return env
}
