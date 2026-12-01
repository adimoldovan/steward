import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CLAUDE_COMMAND, isWrapped, resolveClaudeCommand } from '../shared/claudeCommand.ts'
import { commandRoot, rootedCommand } from '../shared/commandLine.ts'
import { rooted, vmCommand, vmWorkspaceRoot } from '../shared/remoteShell.ts'
import type { CommandStatus, PaneKind, SessionKey, TerminalState } from '../shared/session.ts'
import { singleQuoted } from '../shared/shellQuoting.ts'
import { DEFAULT_START_COMMANDS } from '../shared/startCommands.ts'
import { commandKey, parseSessionKey, sessionKey } from '../shared/session.ts'
import type { Workspace } from '../shared/workspace.ts'
import { commandList, expandTilde, hasFolderSharingChild } from '../shared/workspace.ts'
import {
  ensureSpace,
  hasLaunched,
  hasSpace,
  hasStoredSession,
  hasTranscript,
  installHook,
  liveSessionID,
  markLaunched,
  mostRecentSessionID,
} from './claudeSpaces.ts'
import { readDefaultClaudeCommand } from './configStore.ts'
import { runGit } from './git.ts'
import { scanProgramStatus, STATUS_REPLY } from './programStatus.ts'
import type { AgentState } from './programStatus.ts'
import type { PtyLike, SpawnPty } from './pty.ts'
import { defaultSpawn, OutputBuffer } from './pty.ts'
import { MODE_RESET } from './terminalModes.ts'

const PANES: readonly PaneKind[] = ['claude', 'shell']
const PRIVATE_MODE = /\u001b\[\?([\d;]+)([hl])/g
/** An escape a chunk ended in the middle of, which the next chunk may complete into a `PRIVATE_MODE`. */
const PARTIAL_PRIVATE_MODE = /^\u001b(\[(\?[\d;]*)?)?$/
const BRACKETED_PASTE = 2004
const MOUSE_TRACKING = [1000, 1002, 1003]
/** The reply has the same bytes as the query, so a terminal set to echo them raw would loop without this. */
const STATUS_REPLY_INTERVAL_MS = 1_000

/**
 * A background-spawned session is never resized until someone looks at it, so a degenerate size
 * would leave `claude` wrapping at two columns for as long as the pane stays unwatched.
 */
const INITIAL_COLS = 120
const INITIAL_ROWS = 30

/** How long a quit waits for the killed ptys' exits before it goes on without them. */
export const DRAIN_TIMEOUT_MS = 3_000

/**
 * The claude pane's command line, resolved fresh on every spawn — that is what lets a session
 * started on the first run resume on the next one.
 *
 * `sharesFolder` says a plain worktree of this workspace sits in the same cwd, so the non-git
 * parent has to be adopted as a space too, or its `--continue` resolves to whichever child ran
 * most recently. `ensureSpace` seeds only once, so a later spawn cannot clobber the id the hook
 * has since recorded.
 *
 * Known limit of adopting at spawn rather than at creation: `mostRecentSessionID` reads a cwd the
 * child may already have written to, so opening the child first, with neither holding a sidecar,
 * makes the parent adopt the child's conversation. It takes a hand-written config or a deleted
 * sidecar to reach, and no filter closes it — a transcript names a cwd, not a workspace.
 */
function claudeBaseCommand(workspace: Workspace): string {
  // The app-wide default names a command on *this* machine — `sv claude` is a Mac sandbox tool —
  // and everything a remote workspace runs runs in the VM, where it does not exist. So a remote
  // workspace with no command of its own keeps the plain `claude` it has always had.
  return (
    workspace.claudeCommand ??
    (workspace.remoteCommand === null ? readDefaultClaudeCommand() : DEFAULT_CLAUDE_COMMAND)
  )
}

/** `claudeBase` is taken from the caller so a spawn reads the app-wide default once, not twice. */
export function claudeCommandLine(
  workspace: Workspace,
  cwd: string,
  sharesFolder: boolean,
  claudeBase: string = claudeBaseCommand(workspace),
): string {
  const remote = workspace.remoteCommand

  // Claude's session store for a remote workspace lives in the VM, so a Mac-side transcript says
  // nothing about what runs there, and a pin would set its env var on the Mac side of `orb`. The
  // launch marker stands in for the transcript test, as it does for a wrapped command. Only the
  // body is resolved, never the prefixed line: the bridge-less fallback `orb -m dev-vm claude`
  // would read as a wrapped command and take `-- --continue` on the Mac side of `orb`.
  if (remote !== null) {
    const body = resolveClaudeCommand(claudeBase, null, {
      hasTranscript: false,
      hasStoredSession: hasLaunched(workspace.id),
      sharedCwd: false,
      freshSessionID: '',
    })
    return vmCommand(body, remote, cwd)
  }

  // A wrapper (`sv claude`) runs Claude under another account, whose transcript store and config
  // directory this process cannot read: no pin, no hook, and no `--continue` test of its own. The
  // launch marker stands in for that test (`SessionManager.typed` writes it), and no sidecar is
  // seeded for a session nothing on this side will ever resume.
  const wrapped = isWrapped(claudeBase)
  if (!wrapped) {
    if (workspace.plainWorktree) ensureSpace(workspace.id, randomUUID())
    else if (sharesFolder) ensureSpace(workspace.id, mostRecentSessionID(cwd) ?? randomUUID())
  }
  const isSpace = !wrapped && hasSpace(workspace.id)
  const live = isSpace ? liveSessionID(workspace.id) : null
  const space = isSpace ? { id: workspace.id, liveSessionID: live, settingsPath: installHook() } : null

  return resolveClaudeCommand(claudeBase, space, {
    hasTranscript: live !== null && hasTranscript(cwd, live),
    hasStoredSession: wrapped ? hasLaunched(workspace.id) : hasStoredSession(cwd),
    sharedCwd: workspace.plainWorktree || sharesFolder,
    freshSessionID: randomUUID(),
  })
}

/**
 * What the shell pane types into its local login shell, or null when nothing is typed. Not
 * `RemoteShell.command`'s bare fallback: that would let `${SHELL}` expand on the Mac.
 */
export function shellCommandLine(workspace: Workspace, cwd: string): string | null {
  const remote = workspace.remoteCommand
  if (remote === null) return null
  const vmRoot = vmWorkspaceRoot(cwd)
  return vmRoot === null ? remote : rooted('"${SHELL:-/bin/sh}" -l', remote, vmRoot)
}

/**
 * What a workspace command's own login shell runs: the command, `cd`ed to the workspace root after
 * the profile has run, because a profile may `cd`. A remote workspace runs it in a VM login shell,
 * as the shell pane does.
 */
export function commandPaneLine(workspace: Workspace, cwd: string, command: string): string {
  const remote = workspace.remoteCommand
  if (remote === null) return rootedCommand(command, cwd)
  const root = commandRoot(remote, cwd)
  return rooted(`"\${SHELL:-/bin/sh}" -lc ${singleQuoted(rootedCommand(command, root))}`, remote, root)
}

interface Pane {
  readonly buffer: OutputBuffer
  pty: PtyLike | null
  /** Bumped on every spawn, so a late exit from a killed pty can't clobber its replacement. */
  generation: number
  sawOutput: boolean
  /** The DEC private modes the running program has turned on, which is how a seed knows the TUI is up. */
  readonly modes: Set<number>
  carry: string
  /** Set once a wrapped or remote claude line is typed, cleared by the first keystroke that marks the launch. */
  marksLaunch: boolean
  /** What this pane's Claude last reported. `null` when it has reported nothing that needs showing. */
  agentState: Exclude<AgentState, 'idle'> | null
  /** The text of the report that set `agentState`. Stale once `agentState` is `null`, so read it only beside one. */
  agentMessage: string | null
  statusCarry: string
  lastStatusReplyAt: number
  /** How the last pty ended, or `null` while one runs or before the first. */
  exitCode: number | null
}

/** A workspace command's pane, and the command text its next run (or ⏎ restart) runs. */
interface CommandPane {
  readonly pane: Pane
  command: string
}

interface Session {
  workspace: Workspace
  readonly cwd: string
  /** Whether a plain worktree of this workspace shares the cwd — see `claudeCommandLine`. */
  readonly sharesFolder: boolean
  readonly panes: Record<PaneKind, Pane>
  /** By command name. Never respawned by `open`: a command runs only when asked to. */
  readonly commands: Map<string, CommandPane>
}

function newPane(): Pane {
  return {
    buffer: new OutputBuffer(),
    pty: null,
    generation: 0,
    sawOutput: false,
    modes: new Set(),
    carry: '',
    marksLaunch: false,
    agentState: null,
    agentMessage: null,
    statusCarry: '',
    lastStatusReplyAt: 0,
    exitCode: null,
  }
}

function trackModes(pane: Pane, data: string): void {
  const text = pane.carry + data
  for (const [, params = '', action] of text.matchAll(PRIVATE_MODE)) {
    for (const mode of params.split(';')) {
      if (action === 'h') pane.modes.add(Number(mode))
      else pane.modes.delete(Number(mode))
    }
  }
  const tail = text.slice(text.lastIndexOf('\u001b'))
  pane.carry = PARTIAL_PRIVATE_MODE.test(tail) ? tail : ''
}

/**
 * Claude Code's main TUI turns on mouse tracking and bracketed paste together. Its trust dialog
 * turns on bracketed paste only, and a login shell never turns on mouse tracking, so a seed waits
 * through both rather than being typed into either.
 */
function isTUIReady(pane: Pane): boolean {
  return pane.modes.has(BRACKETED_PASTE) && MOUSE_TRACKING.some((mode) => pane.modes.has(mode))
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

const HANDOVER_FILE = 'handover.md'

/** Enter, the arrows in either cursor mode, and `1`: what accepts Claude's folder trust dialog. */
const TRUST_DIALOG_KEYS = new Set(['\r', '\u001b[A', '\u001b[B', '\u001bOA', '\u001bOB', '1'])

/** An inherited repository override would point both reads below at some other repository. */
const OWN_REPOSITORY = {
  env: {
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_COMMON_DIR: undefined,
    GIT_OBJECT_DIRECTORY: undefined,
  },
}

/**
 * Whether `cwd`'s `handover.md` is a file only this machine wrote. A copy that came with the branch
 * is someone else's words, so it is refused whether the index lists it or HEAD's commit holds it —
 * the second because `git worktree add` writes the index last, and until then every file reads as
 * untracked. Both matches ignore case, as macOS does: a tracked `HANDOVER.md` is the same file to
 * `existsSync`. "Not a repository", no commit yet, a timeout and any other failure answer no.
 */
export async function isLocalHandover(cwd: string): Promise<boolean> {
  const [index, head] = await Promise.all([
    runGit(['--icase-pathspecs', 'ls-files', '--error-unmatch', '--', HANDOVER_FILE], cwd, OWN_REPOSITORY),
    runGit(['ls-tree', '--name-only', '-z', 'HEAD'], cwd, OWN_REPOSITORY),
  ])
  if (index.status !== 1 || head.status !== 0) return false
  return !head.stdout.toString('utf8').split('\0').some((name) => name.toLowerCase() === HANDOVER_FILE)
}

/** `realpath`, falling back to its argument: a folder removed since the spawn's own check must not throw. */
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Owns every pty. Keyed by workspace id, never by path: two workspaces may share a path (plain
 * worktrees) and must still get independent sessions.
 */
export class SessionManager {
  private readonly sessions = new Map<string, Session>()
  /** Prompts waiting for their workspace's Claude TUI, keyed by workspace id — see `seed`. */
  private readonly seeds = new Map<string, { text: string; submit: boolean; onKey: 'drop' | 'paste' }>()
  /** Real paths of adopted worktrees whose `handover.md` is still to be picked up — see `expectHandover`. */
  private readonly handovers = new Set<string>()
  /** Workspaces whose handover check is still running; `forgetSeed` cancels one. */
  private readonly pendingHandovers = new Set<string>()
  /**
   * Keys some view is currently showing. Output for anything else stays in its buffer: with N warm
   * workspaces and two mounted panes, forwarding all of it would serialize 2N−2 streams across the
   * process boundary for a renderer that discards them.
   */
  private readonly attached = new Set<SessionKey>()
  private foreground: string | null = null
  private published: TerminalState = { running: [], attention: [], working: [], done: [], messages: {} }
  private dataListener: ((key: SessionKey, data: string) => void) | null = null
  private exitListener: ((key: SessionKey, exitCode: number) => void) | null = null
  private openedListener: ((workspaceID: string) => void) | null = null
  private outputListener: ((workspaceID: string) => void) | null = null
  private evictedListener: ((workspaceID: string) => void) | null = null
  /**
   * Every pty whose exit has not reached JavaScript yet, killed or not. Not the panes: a kill bumps
   * the pane's generation, which hides the exit from the pane callback but not from this.
   */
  private readonly unexited = new Map<PtyLike, Promise<void>>()
  private drained = false

  constructor(
    private readonly spawn: SpawnPty = defaultSpawn,
    private readonly publish: (state: TerminalState) => void,
    private readonly isUntrackedHandover: (cwd: string) => Promise<boolean> = isLocalHandover,
    /** The command a handover's Claude is sent, or `null` for none: the Handover Command setting. */
    private readonly handoverCommand: () => Promise<string | null> = () => Promise.resolve(DEFAULT_START_COMMANDS.handover),
  ) {}

  onData(listener: (key: SessionKey, data: string) => void): void {
    this.dataListener = listener
  }

  onExit(listener: (key: SessionKey, exitCode: number) => void): void {
    this.exitListener = listener
  }

  /** A new session record, once — a respawn into an existing record does not fire it. */
  onOpened(listener: (workspaceID: string) => void): void {
    this.openedListener = listener
  }

  /** Every chunk from a live pty of either pane, attached or not. */
  onOutput(listener: (workspaceID: string) => void): void {
    this.outputListener = listener
  }

  onEvicted(listener: (workspaceID: string) => void): void {
    this.evictedListener = listener
  }

  /** Whether `workspaceID` already has a session, so a caller can skip the work of building one. */
  isOpen(workspaceID: string): boolean {
    return this.sessions.has(workspaceID)
  }

  isRunning(workspaceID: string): boolean {
    const session = this.sessions.get(workspaceID)
    return session !== undefined && allPanes(session).some((pane) => pane.pty !== null)
  }

  /** Whether claude or the shell runs. A running command does not count: it never stands in for them. */
  hasLivePanes(workspaceID: string): boolean {
    const session = this.sessions.get(workspaceID)
    return session !== undefined && PANES.some((kind) => session.panes[kind].pty !== null)
  }

  /**
   * The first call spawns both panes. A later call is a no-op while either pane runs, and respawns
   * both into their kept buffers when neither does — after a `stop`, or after both exited.
   * `all` is the whole workspace list, which is what says whether a plain worktree shares this
   * workspace's cwd.
   */
  open(workspace: Workspace, all: readonly Workspace[]): void {
    const existing = this.sessions.get(workspace.id)
    if (existing !== undefined) {
      if (this.hasLivePanes(workspace.id)) return
      for (const pane of PANES) this.spawnPane(existing, pane)
      this.publishIfChanged()
      return
    }
    const home = homedir()
    const session: Session = {
      workspace,
      cwd: expandTilde(workspace.path, home),
      sharesFolder: hasFolderSharingChild(all, workspace, home),
      panes: { claude: newPane(), shell: newPane() },
      commands: new Map(),
    }
    this.sessions.set(workspace.id, session)
    for (const pane of PANES) this.spawnPane(session, pane)
    this.openedListener?.(workspace.id)
    this.publishIfChanged()
  }

  /**
   * The retained output plus a liveness flag, and from here on this key's output is forwarded live.
   * The snapshot and the subscription are taken in one turn, so no chunk falls between them.
   */
  attach(key: SessionKey): { buffered: string; alive: boolean } {
    const pane = this.pane(key)
    if (pane === null) return { buffered: '', alive: false }
    this.attached.add(key)
    return { buffered: pane.buffer.read(), alive: pane.pty !== null }
  }

  /** Stop forwarding this key. The pty keeps running and keeps filling its buffer for the next attach. */
  detach(key: SessionKey): void {
    this.attached.delete(key)
  }

  write(key: SessionKey, data: string): void {
    if (typeof data !== 'string') return
    this.pane(key)?.pty?.write(data)
  }

  /**
   * Pre-types `text` into the workspace's Claude pane once its TUI is up. A new
   * worktree has no session yet — it opens when the renderer selects it — so the text waits here,
   * and a restart or an `evictWorkspace` before delivery delivers it to the next pane — a settings
   * change evicts and respawns. Only `forgetSeed` and a key typed first (`typed`) drop it. It goes
   * in as a bracketed paste, so the prompt's own newlines insert rather than submit, and its control
   * characters are stripped so it cannot end that paste early and type keys of its own. `submit` presses Enter after it. `onKey`
   * is what a key typed first does to a submitted seed (`typed`): `drop` it, or `paste` it unsubmitted,
   * for text the reader wrote and must not lose.
   */
  seed(workspaceID: string, text: string, submit = false, onKey: 'drop' | 'paste' = 'drop'): void {
    const cleaned = text
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
      .replace(/\n+$/, '')
    if (cleaned.trim() === '') return
    this.seeds.set(workspaceID, { text: cleaned, submit, onKey })
    const pane = this.sessions.get(workspaceID)?.panes.claude
    if (pane !== undefined) this.deliverSeed(workspaceID, pane)
  }

  /**
   * Arms the handover pickup for the worktree at `realPath`, which the app adopted rather than made.
   * The first claude pane spawned there uses the arm up, and is sent the Handover Command if the folder
   * holds a `handover.md` that git does not track — so a file that turns up later, in a conversation
   * already under way, is never acted on. The file is a prompt, so only adopted worktrees are armed,
   * and a tracked one is refused: it came with the branch, from whoever wrote the branch.
   */
  expectHandover(realPath: string): void {
    this.handovers.add(realPath)
  }

  /** Whether `realPath`'s pickup is still armed: no claude pane has spawned there yet. */
  isHandoverArmed(realPath: string): boolean {
    return this.handovers.has(realPath)
  }

  /** For a workspace that has left the sidebar, archived or removed, whose prompt must not come back with it. */
  forgetSeed(workspaceID: string): void {
    this.seeds.delete(workspaceID)
    this.pendingHandovers.delete(workspaceID)
  }

  /**
   * A keystroke or paste of the reader's own, as opposed to the mouse, focus and query replies that
   * also arrive through `write`. The first one after a wrapped or remote claude line ran is what marks the
   * launch, so a pane opened and left without a word does not make the next one `--continue`. A
   * dead pane's keys reach no process — its ⏎ is the restart — so they mark nothing, and call off
   * nothing. A live claude pane's key also calls off a handover check still running, and the submit
   * of a seed not yet sent: the reader has started talking, and a submit would send their
   * half-typed line with it. The seed goes too, unless its `onKey` is `paste`. The one exception is a key that answers Claude's folder trust dialog — Enter, ↑, ↓ or
   * `1` — since that is how the reader lets the seed through. `data` is the key's text.
   */
  typed(key: SessionKey, data = ''): void {
    const parsed = parseSessionKey(key)
    if (parsed === null) return
    const pane = this.pane(key)
    if (pane === null || pane.pty === null) return
    if ('pane' in parsed && parsed.pane === 'claude') {
      if (!TRUST_DIALOG_KEYS.has(data)) {
        this.pendingHandovers.delete(parsed.workspaceID)
        const seed = this.seeds.get(parsed.workspaceID)
        if (seed?.submit === true) {
          if (seed.onKey === 'paste') seed.submit = false
          else this.seeds.delete(parsed.workspaceID)
        }
      }
    }
    if (!pane.marksLaunch) return
    pane.marksLaunch = false
    markLaunched(parsed.workspaceID)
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
    // A command reruns through `runCommand`, which reads the config's current text.
    if ('command' in parsed) return false
    this.killPane(session.panes[parsed.pane])
    this.spawnPane(session, parsed.pane)
    this.publishIfChanged()
    return session.panes[parsed.pane].pty !== null
  }

  /**
   * Runs `command` in the pty of the workspace command `name`, unless a run is still going: a second
   * click must not kill a build half done. The text is the config's, read by the caller at run time,
   * so an edited command runs as edited. A no-op without an open session.
   */
  runCommand(workspaceID: string, name: string, command: string): CommandStatus {
    const session = this.sessions.get(workspaceID)
    if (session === undefined) return 'idle'
    let entry = session.commands.get(name)
    if (entry === undefined) {
      entry = { pane: newPane(), command }
      session.commands.set(name, entry)
    }
    if (entry.pane.pty === null) {
      entry.command = command
      this.spawnCommand(session, name, entry)
      this.publishIfChanged()
    }
    return commandStatus(entry.pane)
  }

  /**
   * Drops the command panes whose command left the config, killing a run that is still going: no
   * tab could show it or stop it. A workspace not in `workspaces` is left to `evictWorkspace`.
   */
  pruneCommands(workspaces: readonly Workspace[]): void {
    for (const session of this.sessions.values()) {
      const workspace = workspaces.find((candidate) => candidate.id === session.workspace.id)
      if (workspace === undefined) continue
      const names = new Set(commandList(workspace).map((command) => command.name))
      const gone = [...session.commands.keys()].filter((name) => !names.has(name))
      for (const name of gone) {
        this.killCommand(session, name)
        session.commands.delete(name)
      }
    }
    this.publishIfChanged()
  }

  /** Every command of `workspaceID` that has run since its session opened, by name. */
  commandStatuses(workspaceID: string): Record<string, CommandStatus> {
    const statuses: Record<string, CommandStatus> = {}
    for (const [name, { pane }] of this.sessions.get(workspaceID)?.commands ?? []) statuses[name] = commandStatus(pane)
    return statuses
  }

  /**
   * Kills both panes and drops the `Session` record entirely, so the next `open()` rebuilds it from
   * a fresh `Workspace` — how a `setWorkspaceSettings` mutation makes a changed `remoteCommand` or
   * `claudeCommand` take effect on a session that is already running (f-243): `open()` respawns
   * into a record that still exists rather than rebuilding it, and
   * `claudeCommandLine`/`shellCommandLine` are only ever resolved from the cached `Workspace`. A
   * no-op for an id with no open session.
   *
   * Never reopens on its own — this method takes only an id, not the fresh `Workspace` and workspace
   * list `open()` needs. `ipc.ts`'s mutate handler is the caller with both in hand, and it re-opens
   * immediately when the evicted id is `foregroundWorkspaceID`: killing both panes bumps their
   * `generation` (`killPane`), which is what suppresses the real pty's `onExit` for a respawn already
   * in flight (`restart`'s own trick) — so a dropped foreground session, left un-reopened, would show
   * no exit notice and no restart affordance, just two silently dead panes. A background workspace has
   * no such visible panes to leave dead, so it is left for the ordinary open-on-select path.
   */
  evictWorkspace(workspaceID: string): void {
    const session = this.sessions.get(workspaceID)
    if (session === undefined) return
    this.killCommands(session)
    for (const pane of allPanes(session)) this.killPane(pane)
    this.sessions.delete(workspaceID)
    this.evictedListener?.(workspaceID)
    this.publishIfChanged()
  }

  /**
   * Kills both panes and keeps the record and its buffers, so the next `open` respawns into
   * the same scrollback. The kill hides each pty's own exit, so the exit is reported here instead: a
   * pane on screen shows its notice rather than going silently dead. A no-op with no session.
   */
  stop(workspaceID: string): void {
    const session = this.sessions.get(workspaceID)
    if (session === undefined) return
    for (const kind of PANES) {
      const pane = session.panes[kind]
      if (pane.pty === null) continue
      this.killPane(pane)
      this.exitListener?.(sessionKey(workspaceID, kind), 0)
    }
    this.killCommands(session)
    this.publishIfChanged()
  }

  setForeground(workspaceID: string | null): void {
    this.foreground = workspaceID
    const claude = workspaceID === null ? undefined : this.sessions.get(workspaceID)?.panes.claude
    if (claude?.agentState === 'done') claude.agentState = null
    this.publishIfChanged()
  }

  /** The workspace the renderer currently has open, or `null`. See `evictWorkspace`'s doc. */
  get foregroundWorkspaceID(): string | null {
    return this.foreground
  }

  /**
   * Kills every pty and resolves once each exit has reached JavaScript, or after `timeoutMs`.
   * A pty exit that lands while Node tears down aborts the app, so after this nothing spawns again.
   * One-way: nothing undoes it, so a quit cancelled after the drain leaves every terminal dead.
   */
  async drain(timeoutMs = DRAIN_TIMEOUT_MS): Promise<void> {
    this.drained = true
    const exits = [...this.unexited.values()]
    for (const session of this.sessions.values()) {
      for (const pane of allPanes(session)) this.killPane(pane)
    }
    this.publishIfChanged()
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))
    await Promise.race([Promise.all(exits), bound])
    clearTimeout(timer)
  }

  state(): TerminalState {
    const state: TerminalState = { running: [], attention: [], working: [], done: [], messages: {} }
    for (const [id, session] of this.sessions) {
      if (this.isRunning(id)) state.running.push(id)
      const agentState = session.panes.claude.agentState
      if (agentState === null) continue
      state[agentState === 'blocked' ? 'attention' : agentState].push(id)
      const message = session.panes.claude.agentMessage
      if (message !== null) state.messages[id] = message
    }
    return state
  }

  private pane(key: SessionKey): Pane | null {
    const parsed = parseSessionKey(key)
    if (parsed === null) return null
    const session = this.sessions.get(parsed.workspaceID)
    if ('command' in parsed) return session?.commands.get(parsed.command)?.pane ?? null
    return session?.panes[parsed.pane] ?? null
  }

  /**
   * Output the manager makes itself: into the buffer for the next replay, and on to a view that is
   * watching now. Not through `outputListener`, deliberately — that one is the idle sweep's activity
   * clock, and a workspace that produced nothing must not look busy for having been written to.
   */
  private deliver(pane: Pane, key: SessionKey, text: string): void {
    pane.buffer.append(text)
    if (this.attached.has(key)) this.dataListener?.(key, text)
  }

  private deliverSeed(workspaceID: string, pane: Pane): void {
    const seed = this.seeds.get(workspaceID)
    if (seed === undefined || pane.pty === null || !isTUIReady(pane)) return
    this.seeds.delete(workspaceID)
    pane.pty.write(`\u001b[200~${seed.text}\u001b[201~${seed.submit ? '\r' : ''}`)
    // A submitted seed starts a conversation as surely as a keystroke does.
    if (seed.submit && pane.marksLaunch) {
      pane.marksLaunch = false
      markLaunched(workspaceID)
    }
  }

  private spawnPane(session: Session, kind: PaneKind): void {
    if (this.drained) return
    const pane = session.panes[kind]
    const generation = ++pane.generation
    pane.sawOutput = false
    pane.modes.clear()
    pane.carry = ''
    pane.marksLaunch = false
    pane.agentState = null
    pane.statusCarry = ''
    pane.lastStatusReplyAt = 0
    const key = sessionKey(session.workspace.id, kind)

    if (!isDirectory(session.cwd)) {
      this.reportFailure(pane, key, `Workspace path is not an existing directory: ${session.cwd}`)
      return
    }

    const claudeBase = kind === 'claude' ? claudeBaseCommand(session.workspace) : null
    const command =
      claudeBase !== null
        ? claudeCommandLine(session.workspace, session.cwd, session.sharesFolder, claudeBase)
        : shellCommandLine(session.workspace, session.cwd)
    // Only a wrapped or remote command's marker stands in for the transcript test — see `hasLaunched`.
    const marks = claudeBase !== null && (session.workspace.remoteCommand !== null || isWrapped(claudeBase))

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
    if (kind === 'claude' && this.handovers.size > 0 && this.handovers.delete(realPath(session.cwd))) {
      if (existsSync(join(session.cwd, HANDOVER_FILE))) {
        // The seed waits for the TUI anyway, which takes longer than these git calls.
        const id = session.workspace.id
        this.pendingHandovers.add(id)
        Promise.all([this.isUntrackedHandover(session.cwd), this.handoverCommand()]).then(
          ([untracked, command]) => {
            if (this.pendingHandovers.delete(id) && untracked && command !== null) this.seed(id, command, true)
          },
          () => this.pendingHandovers.delete(id),
        )
      }
    }
    // Not the first spawn attempt, so something ran — or tried to — in this buffer before. The
    // generation cannot say that on its own: `evictWorkspace` drops the record, so the respawn a
    // settings change makes (`ipc.ts`) starts a pane at generation 1 while the view it feeds is
    // still mounted, still attached, and still holding the dead session's modes.
    if (generation > 1 || this.attached.has(key)) this.deliver(pane, key, MODE_RESET)
    let exitArrived: () => void = () => {}
    this.unexited.set(pty, new Promise((resolve) => (exitArrived = resolve)))
    // A child that prints an error and exits still has that output delivered; what a dead pane must
    // not do is take the auto-run line or ring the sidebar.
    let exited = false

    pty.onData((data) => {
      if (pane.generation !== generation) return
      this.deliver(pane, key, data)
      this.outputListener?.(session.workspace.id)
      if (exited) return
      if (kind === 'claude') this.trackStatus(session.workspace.id, pane, pty, data)
      if (!pane.sawOutput) {
        // No "process launched" callback exists, so first output stands in for "the shell can take
        // input"; writing earlier races shell startup.
        pane.sawOutput = true
        if (command !== null) pty.write(`${command}\n`)
        pane.marksLaunch = marks
      }
      if (kind === 'claude') {
        trackModes(pane, data)
        this.deliverSeed(session.workspace.id, pane)
      }
    })

    pty.onExit(({ exitCode }) => {
      this.unexited.delete(pty)
      exitArrived()
      if (pane.generation !== generation || exited) return
      exited = true
      pane.pty = null
      pane.agentState = null
      this.exitListener?.(key, exitCode)
      this.publishIfChanged()
    })
  }

  /**
   * The kill hides each pty's own exit, so the exit is reported here, as a failure: a command killed
   * half way did not succeed, and its tab must not stay on a spinner.
   */
  private killCommands(session: Session): void {
    for (const name of session.commands.keys()) this.killCommand(session, name)
  }

  private killCommand(session: Session, name: string): void {
    const pane = session.commands.get(name)?.pane
    if (pane === undefined || pane.pty === null) return
    this.killPane(pane)
    pane.exitCode = KILLED_EXIT_CODE
    this.exitListener?.(commandKey(session.workspace.id, name), KILLED_EXIT_CODE)
  }

  /** A command's pty: the shell runs the one line and exits with its status, which is the tab's dot. */
  private spawnCommand(session: Session, name: string, entry: CommandPane): void {
    if (this.drained) return
    const { pane } = entry
    const generation = ++pane.generation
    pane.exitCode = null
    const key = commandKey(session.workspace.id, name)
    if (generation > 1 || this.attached.has(key)) this.deliver(pane, key, MODE_RESET)

    if (!isDirectory(session.cwd)) {
      pane.exitCode = 1
      this.reportFailure(pane, key, `Workspace path is not an existing directory: ${session.cwd}`)
      return
    }

    let pty: PtyLike
    try {
      pty = this.spawn(
        process.env.SHELL ?? '/bin/zsh',
        ['-l', '-i', '-c', commandPaneLine(session.workspace, session.cwd, entry.command)],
        { cwd: session.cwd, env: paneEnvironment(), cols: INITIAL_COLS, rows: INITIAL_ROWS },
      )
    } catch (error) {
      pane.exitCode = 1
      this.reportFailure(pane, key, error instanceof Error ? error.message : String(error))
      return
    }
    pane.pty = pty
    let exitArrived: () => void = () => {}
    this.unexited.set(pty, new Promise((resolve) => (exitArrived = resolve)))

    pty.onData((data) => {
      if (pane.generation !== generation) return
      this.deliver(pane, key, data)
      this.outputListener?.(session.workspace.id)
    })

    pty.onExit(({ exitCode, signal }) => {
      this.unexited.delete(pty)
      exitArrived()
      if (pane.generation !== generation) return
      // zsh execs the last command of a `-c` line, so a Ctrl-C kills the pty's own process: as a shell does, 128 + signal.
      const code = signal ? 128 + signal : exitCode
      pane.pty = null
      pane.exitCode = code
      this.exitListener?.(key, code)
      this.publishIfChanged()
    })
  }

  /**
   * A pane that never spawned shows why in its own content, so a renderer already attached is not left
   * blank. Each retry of the same failure would add the same line again, so the buffer keeps one.
   */
  private reportFailure(pane: Pane, key: SessionKey, message: string): void {
    const text = `${message}\r\n`
    if (!pane.buffer.read().endsWith(text)) pane.buffer.append(text)
    if (this.attached.has(key)) this.dataListener?.(key, text)
  }

  /** An explicit kill may deliver no exit event, so the pane is marked dead here rather than in the callback. */
  private killPane(pane: Pane): void {
    const pty = pane.pty
    pane.pty = null
    pane.generation += 1
    pane.agentState = null
    if (pty !== null) pty.kill()
  }

  private trackStatus(workspaceID: string, pane: Pane, pty: PtyLike, data: string): void {
    const { carry, queried, state, message } = scanProgramStatus(pane.statusCarry, data)
    pane.statusCarry = carry
    if (queried && Date.now() - pane.lastStatusReplyAt >= STATUS_REPLY_INTERVAL_MS) {
      pane.lastStatusReplyAt = Date.now()
      pty.write(STATUS_REPLY)
    }
    if (state === null) return
    const seen = state === 'idle' || (state === 'done' && workspaceID === this.foreground)
    pane.agentState = seen ? null : state
    pane.agentMessage = message
    this.publishIfChanged()
  }

  private publishIfChanged(): void {
    const state = this.state()
    const { published } = this
    if (
      sameSet(state.running, published.running) &&
      sameSet(state.attention, published.attention) &&
      sameSet(state.working, published.working) &&
      sameSet(state.done, published.done) &&
      JSON.stringify(state.messages) === JSON.stringify(published.messages)
    ) {
      return
    }
    this.published = state
    this.publish(state)
  }
}

/** What `stop` reports for a command it killed: 128 + SIGHUP, what a shell reports for a hung-up child. */
const KILLED_EXIT_CODE = 129

function allPanes(session: Session): Pane[] {
  return [...PANES.map((kind) => session.panes[kind]), ...[...session.commands.values()].map(({ pane }) => pane)]
}

function commandStatus(pane: Pane): CommandStatus {
  if (pane.pty !== null) return 'running'
  return pane.exitCode === null ? 'idle' : { exitCode: pane.exitCode }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Variables that belong to the app, not to a shell someone types into. */
const APP_ONLY = ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']

/**
 * The pane's environment: everything the app inherited, minus what is the app's own business, plus
 * three constants (`TERM`/`COLORTERM`/`LANG`).
 *
 * `LANG` is the one that matters and the one no test could see. It is set only when absent, so a
 * user's own locale still wins; the default is there because `launchctl getenv LANG` on this
 * machine prints nothing, so an app started from Finder or the Dock has none to inherit and its
 * panes would run in the C locale. Every tested path — Vitest, Playwright, `npm start` — inherits a
 * developer shell's `LANG` and hides that.
 *
 * `PATH` is inherited rather than left to the login shell to build. `STEWARD_SPACE_ID` is
 * deliberately absent here — it is a shell assignment typed into the pty as part of the claude
 * command line.
 */
function paneEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (APP_ONLY.includes(name) || name.startsWith('STEWARD_')) continue
    env[name] = value
  }
  env['TERM'] = 'xterm-256color'
  env['COLORTERM'] = 'truecolor'
  env['LANG'] ??= 'en_US.UTF-8'
  return env
}
