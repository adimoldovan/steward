import { _electron as electron, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PaneKind as SessionPaneKind } from '../../src/shared/session.ts'

/** `command` is the workspace command pane on show, mounted after the hidden shell. */
type PaneKind = SessionPaneKind | 'command'
import type { WorkspaceCommand } from '../../src/shared/workspace.ts'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * Every fixture workspace runs this instead of `claude`, so no test ever launches the real
 * thing. `cat` also keeps the pane alive and echoing, which is what the copy spec pastes into.
 */
const CLAUDE_STAND_IN = '/bin/cat'

/**
 * Settings on every fixture workspace, so the default suite never runs the real `gh` or `fizzy`
 * against the developer's own account: the Issues and Pull Requests panes stay unbuilt, and the tool
 * word the worktree PR detector runs — which a git worktree inherits from its parent, and which no
 * setting turns off — is a command that only fails. Only `extraWorkspaces` can turn the lists on.
 */
const NO_REMOTE_LISTS = { issuesEnabled: false, pullRequestsFilter: 'none', ghCommand: '/usr/bin/false' }

/**
 * Printed by the `claude` shim function (see `claudeShim`) before it hands off to `cat`, so a spec
 * can prove the shim actually ran instead of silently falling through to the real `claude` this
 * machine has installed.
 */
export const CLAUDE_SHIM_MARKER = 'STEWARD-E2E-CLAUDE-SHIM'

interface FixtureShape {
  id: string
  name: string
  /** Directory name under the fixture root. Also what a worktree row shows as its label. */
  dir: string
  parentID: string | null
  group: string | null
  archivedAt: number | null
  plainWorktree: boolean
  /** Absent for every fixture but the one the command palette spec drives. */
  commands?: WorkspaceCommand[]
}

/**
 * The sidebar cases — groups, nesting, an archived worktree, an ungrouped workspace — with real
 * directories underneath, because each spawns a login shell.
 */
const FIXTURE: readonly FixtureShape[] = [
  {
    id: 'alpha1',
    name: 'frontend',
    dir: 'frontend',
    parentID: null,
    group: 'Alpha',
    archivedAt: null,
    plainWorktree: false,
    commands: [{ name: 'Print Marker', command: 'echo PALETTE-MARKER', shortcut: null }],
  },
  {
    id: 'beta1',
    name: 'billing-api',
    dir: 'billing-api',
    parentID: null,
    group: 'Beta',
    archivedAt: null,
    plainWorktree: false,
    // Fixture commands: one on a plain shortcut, and one on ⇧⌘K, which used to also open the
    // command palette.
    commands: [
      { name: 'Print Shortcut Marker', command: 'echo SHORTCUT-MARKER', shortcut: 'cmd+shift+9' },
      { name: 'Print ShiftCmdK Marker', command: 'echo SHIFTCMDK-MARKER', shortcut: 'cmd+shift+k' },
    ],
  },
  { id: 'lonely', name: 'scratch', dir: 'scratch', parentID: null, group: null, archivedAt: null, plainWorktree: false },
  { id: 'alpha2', name: 'docs-site', dir: 'docs-site', parentID: null, group: 'Alpha', archivedAt: null, plainWorktree: false },
  { id: 'alpha2-w1', name: 'fix-nav', dir: 'wt-fix-nav', parentID: 'alpha2', group: null, archivedAt: null, plainWorktree: false },
  { id: 'alpha2-w2', name: 'redesign', dir: 'wt-redesign', parentID: 'alpha2', group: null, archivedAt: null, plainWorktree: true },
  { id: 'alpha2-w3', name: 'old-experiment', dir: 'wt-old-experiment', parentID: 'alpha2', group: null, archivedAt: 1700000000, plainWorktree: false },
  { id: 'beta2', name: 'billing-worker', dir: 'billing-worker', parentID: null, group: 'Beta', archivedAt: null, plainWorktree: false },
]

/**
 * The one fixture workspace that is a real git repository. It has to be built before the app
 * launches: `GitRepoIDStore` reads the repository set once at construction, and that answer is what
 * mounts the changed-files pane at all. `scratch` is the workspace no other spec drives.
 */
export const GIT_WORKSPACE_ID = 'lonely'

/** The committed text of `fold.js` — the diff's original side. */
export const FOLD_HEAD_TEXT = [
  'function outer() {',
  "  const alpha = 'HEAD-ALPHA'",
  "  const beta = 'HEAD-BETA'",
  '}',
].join('\n')

/**
 * Its working-tree text — the diff's modified side, and the region the fold control collapses. One
 * function, so the modified side has exactly one foldable line; the three body lines carry markers
 * that appear nowhere else, so a fold that leaves any of them on screen is caught by name.
 */
export const FOLD_WORKTREE_TEXT = [
  'function outer() {',
  "  const alpha = 'WORKTREE-ALPHA'",
  "  const beta = 'WORKTREE-BETA'",
  "  const gamma = 'WORKTREE-GAMMA'",
  '}',
].join('\n')

/**
 * A staged change (`staged.txt`), an unstaged one (`fold.js`) and an untracked file (`fresh.txt`),
 * on one commit. Identity and hooks come from flags rather than the machine's own git config, so the
 * fixture is the same repository on any developer's Mac.
 */
function buildGitRepository(path: string): void {
  const git = (...args: string[]): void => {
    execFileSync(
      '/usr/bin/git',
      ['-c', 'user.name=Steward Fixture', '-c', 'user.email=fixture@steward.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.excludesFile=/dev/null', ...args],
      { cwd: path, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }, stdio: 'pipe' },
    )
  }
  const write = (name: string, text: string): void => writeFileSync(join(path, name), text, 'utf8')

  write('fold.js', FOLD_HEAD_TEXT)
  write('staged.txt', 'before\n')
  git('init', '-b', 'main')
  git('add', 'fold.js', 'staged.txt')
  git('commit', '-m', 'base')

  write('fold.js', FOLD_WORKTREE_TEXT)
  write('staged.txt', 'after\n')
  write('fresh.txt', 'brand new\n')
  git('add', 'staged.txt')
}

export interface FixtureWorkspace {
  id: string
  name: string
  path: string
}

interface OpenedApp {
  app: ElectronApplication
  window: Page
}

/**
 * Chromium's own sandbox cannot initialize inside an agent's macOS Seatbelt sandbox: every helper
 * dies with `sandbox initialization failed: Operation not permitted`, the GPU process is restarted
 * six times, and the browser then aborts with `GPU process isn't usable. Goodbye.` — so the renderer
 * never loads and every spec fails waiting for a navigation that cannot finish. `STEWARD_E2E_NO_SANDBOX=1`
 * drops Chromium's sandbox so the suite can run there. It is off by default, and CI must never set
 * it: a run without the sandbox is not the configuration the app ships in.
 */
export const UNSANDBOXED = process.env.STEWARD_E2E_NO_SANDBOX === '1'

if (UNSANDBOXED && process.env.CI) {
  throw new Error('STEWARD_E2E_NO_SANDBOX drops Chromium\'s sandbox and skips an assertion. CI must not set it.')
}

const SANDBOX_ARGS: readonly string[] = UNSANDBOXED ? ['--no-sandbox'] : []

// Xvfb has no GPU. Chromium no longer falls back to SwiftShader for WebGL without this flag.
const GL_ARGS: readonly string[] = process.platform === 'linux' ? ['--enable-unsafe-swiftshader'] : []

let display: Promise<string> | undefined

/**
 * One Xvfb display per worker on Linux. Windows that share a display take focus from each other,
 * and a window that loses focus drops its hover card and its pointer capture.
 */
function workerDisplay(): Promise<string> {
  display ??= new Promise((resolve, reject) => {
    const xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1920x1200x24', '-nolisten', 'tcp'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    xvfb.once('error', reject)
    xvfb.stdout.once('data', (data) => resolve(`:${String(data).trim()}`))
    xvfb.unref()
    process.once('exit', () => xvfb.kill())
  })
  return display
}

/** One launch, killed rather than left behind if no window arrives inside `timeout`. */
async function launchOnce(
  root: string,
  configDir: string,
  timeout: number,
  extraEnv: Readonly<Record<string, string>>,
): Promise<OpenedApp> {
  const app = await electron.launch({
    // Its own Chromium profile, so a run leaves nothing in the real
    // ~/Library/Application Support/Steward Dev that a hand-started dev app also uses.
    // `-ApplePersistenceIgnoreState YES` lands in NSUserDefaults' argument domain for this process only:
    // it suppresses the crash-history "reopen windows?" alert described at `openApp`, without writing
    // the developer's defaults. It must follow the app path, or Electron would take `YES` as the app.
    args: [...SANDBOX_ARGS, ...GL_ARGS, `--user-data-dir=${join(root, 'chromium')}`, '.', '-ApplePersistenceIgnoreState', 'YES'],
    env: {
      ...process.env,
      ...(process.platform === 'linux' ? { DISPLAY: await workerDisplay() } : {}),
      STEWARD_CONFIG_DIR: configDir,
      STEWARD_HIDE_WINDOW: process.platform === 'darwin' ? '1' : '',
      // `paneText` reads `.xterm-rows`, which only the DOM renderer draws. `webglTerminal` turns
      // this off for the spec that proves a real launch gets the WebGL renderer.
      STEWARD_TERMINAL_RENDERER: 'dom',
      // `idle.spec.ts` is the only spec that turns the policy on, and so the only one this reaches:
      // the timer exists only while `idleEviction` is enabled, and that spec would otherwise sit
      // through a real 30 s to watch one sweep land. Lowering this cannot sweep the workspace the
      // spec is about to watch, because `isIdle` exempts whichever workspace is in the foreground —
      // the cadence does not enter that decision at all. See `sweepIntervalMs`.
      STEWARD_IDLE_SWEEP_MS: '1000',
      ...extraEnv,
    },
  })
  processes.set(app, app.process())
  try {
    return { app, window: await app.firstWindow({ timeout }) }
  } catch (error) {
    // SIGKILL rather than `close()`: a process that never opened a window does not close either,
    // and waiting for it is how a stalled launch became a 90s worker teardown.
    processes.get(app)?.kill('SIGKILL')
    await app.close().catch(() => undefined)
    throw error
  }
}

/**
 * A launch that opens no window is not a cold start. `sample` on a stalled process shows AppKit
 * inside `NSPersistentUIRestorer promptToIgnorePersistentStateWithCrashHistory:` → `NSAlert
 * runModal`: a modal "reopen the windows?" alert is sitting in front of
 * `applicationDidFinishLaunching`, so `app.whenReady()` never resolves and no window is ever made.
 * Nobody is at the keyboard of a test run to dismiss it. AppKit raises it from crash history for
 * bundle `com.github.Electron`, and the SIGKILL above is what writes that history — so a stalled
 * run makes the next one stall, and a longer timeout or a warm-up launch only feeds the loop.
 * Removing `~/Library/'Saved Application State'/com.github.Electron.savedState` did not clear the
 * stall; `-ApplePersistenceIgnoreState YES` in `launchOnce` does, and a sample of a launch with it
 * showed no alert. The relaunch below stays as a retry for any other cold-start stall. It lives here rather than in Playwright's `retries`,
 * which would re-run failed assertions too and teach everyone that red means "run it again".
 */
async function openApp(
  root: string,
  configDir: string,
  extraEnv: Readonly<Record<string, string>>,
): Promise<OpenedApp> {
  try {
    return await launchOnce(root, configDir, 45_000, extraEnv)
  } catch (error) {
    console.warn('The Steward window never opened; relaunching once.', error)
    return await launchOnce(root, configDir, 30_000, extraEnv)
  }
}

export interface LaunchedApp {
  app: ElectronApplication
  window: Page
  /** The generated workspaces, in file order. */
  workspaces: readonly FixtureWorkspace[]
  /** Absolute path of the mouse probe, inside the fixture root. */
  probePath: string
  /** The app's config directory, holding the fixture's `workspaces.json`. */
  configDir: string
  /**
   * Quits the app without removing the fixture, so a spec can read the fixture's files after
   * shutdown. Idempotent: `close()` calls it, so every other spec's `finally { await close() }`
   * is unaffected.
   */
  quitApp(): Promise<void>
  /** Quits the app (if not already) and removes the fixture. Removes it once, whichever handle calls it. */
  close(): Promise<void>
  /**
   * Quits this app (if not already) and launches a new one on the same fixture root and both config
   * directories. Use the handle it returns from then on; this one's `app` and `window` are dead.
   */
  relaunch(): Promise<LaunchedApp>
}

function workspacePath(workspaces: readonly FixtureWorkspace[], id: string): string {
  const found = workspaces.find((workspace) => workspace.id === id)
  if (found === undefined) throw new Error(`No fixture workspace named ${id}`)
  return found.path
}

export interface LaunchAppOptions {
  /**
   * Swap every fixture workspace's `claudeCommand` from `/bin/cat` to the literal `claude`, and
   * make that name resolve to a stand-in instead of the real `claude` this machine has installed —
   * needed by any spec that has to see `resolveClaudeCommand` actually augment the command line
   * (`resolveClaudeCommand` only touches a base that names `claude`).
   *
   * The stand-in is a zsh function, not a `PATH` entry. The panes spawn
   * `$SHELL -l -i`, and macOS's `/etc/zprofile` runs `path_helper`, which rebuilds `PATH` with
   * `/etc/paths` entries first and appends the inherited ones after — so a `claude` shim dropped
   * in `/usr/local/bin` or a Homebrew prefix would lose to a real `claude` already on one of those
   * paths. A zsh **function** takes precedence over every `PATH` lookup, with no ordering to lose.
   */
  claudeShim?: boolean
  /**
   * Workspaces appended to the fixture's `workspaces.json` as given, at directories the spec built
   * itself. A spec that needs a directory other than a fresh temporary one — a git repository with a
   * real remote, say — makes it before the launch, because the repository set is read once at startup.
   */
  extraWorkspaces?: ReadonlyArray<{ id: string; name: string; path: string; settings?: Readonly<Record<string, unknown>> }>
  /** Top-level keys written beside `workspaces` in the fixture's `workspaces.json`, such as `idleEviction`. */
  topLevel?: Readonly<Record<string, unknown>>
  /** Draw the terminals with WebGL, as a real launch does. `paneText` reads nothing from such a pane. */
  webglTerminal?: boolean
}

/**
 * Launches Steward against a fixture built for this run: a temporary directory per workspace,
 * a `workspaces.json` pointing at them, and its own config directory — so a spec only ever spawns a
 * shell somewhere it created, and the real `~/.config/steward` is untouched.
 */
export async function launchApp(options: LaunchAppOptions = {}): Promise<LaunchedApp> {
  // Resolved through /private, so a shell's `pwd -P` matches what the test expects.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'steward-e2e-')))
  const configDir = join(root, 'config')
  mkdirSync(configDir)

  let extraEnv: Record<string, string> = {}
  if (options.claudeShim === true) {
    // A dedicated ZDOTDIR, so this is the *only* zsh dotfile in play — the developer's own
    // ~/.zshrc etc. never load. zsh sources $ZDOTDIR/.zshenv for every invocation, before the
    // profile files that path_helper runs from, so the function is defined whatever else changes.
    const zdotdir = join(root, 'zdotdir')
    mkdirSync(zdotdir)
    writeFileSync(
      join(zdotdir, '.zshenv'),
      `claude() { print -r -- '${CLAUDE_SHIM_MARKER}'; exec /bin/cat; }\n`,
      'utf8',
    )
    // spawnPane falls back to /bin/zsh only when SHELL is unset (sessions.ts:278); force it so the
    // function above — meaningless to any other shell — is what actually runs.
    extraEnv = { ZDOTDIR: zdotdir, SHELL: '/bin/zsh' }
  }
  if (options.webglTerminal === true) extraEnv.STEWARD_TERMINAL_RENDERER = ''

  const workspaces: FixtureWorkspace[] = FIXTURE.map((shape) => ({
    id: shape.id,
    name: shape.name,
    path: join(root, 'workspaces', shape.dir),
  }))
  for (const workspace of workspaces) mkdirSync(workspace.path, { recursive: true })
  buildGitRepository(workspacePath(workspaces, GIT_WORKSPACE_ID))

  const file: { workspaces: Array<Record<string, unknown>> } = {
    ...options.topLevel,
    workspaces: FIXTURE.map((shape) => ({
      id: shape.id,
      name: shape.name,
      path: workspacePath(workspaces, shape.id),
      parentID: shape.parentID,
      group: shape.group,
      archivedAt: shape.archivedAt,
      plainWorktree: shape.plainWorktree,
      claudeCommand: options.claudeShim === true ? 'claude' : CLAUDE_STAND_IN,
      ...NO_REMOTE_LISTS,
      ...(shape.commands === undefined ? {} : { commands: shape.commands }),
    })),
  }
  for (const extra of options.extraWorkspaces ?? []) {
    file.workspaces.push({
      id: extra.id,
      name: extra.name,
      path: extra.path,
      parentID: null,
      group: null,
      archivedAt: null,
      plainWorktree: false,
      claudeCommand: CLAUDE_STAND_IN,
      ...extra.settings,
    })
  }
  writeFileSync(join(configDir, 'workspaces.json'), JSON.stringify(file, null, 2), 'utf8')

  const probePath = join(root, 'mouse-probe.cjs')
  copyFileSync(join(here, 'mouseProbe.cjs'), probePath)

  let removed = false
  const removeRoot = (): void => {
    if (removed) return
    removed = true
    rmSync(root, { recursive: true, force: true })
  }

  const launched = async (): Promise<LaunchedApp> => {
    let opened: OpenedApp
    try {
      opened = await openApp(root, configDir, extraEnv)
    } catch (error) {
      // A launch that never returns has no `close` to call, and would otherwise leave its fixture
      // behind in the temporary directory.
      removeRoot()
      throw error
    }
    const { app, window } = opened
    let quit = false
    const quitApp = async (): Promise<void> => {
      if (quit) return
      quit = true
      // A spec that quit the app itself (`quit.spec.ts`) leaves nothing to close.
      if (hasExited(app)) return
      // Any buffer a spec left edited would hold the quit on the unsaved-changes prompt, with nobody
      // at the keyboard to answer it.
      await answerMessageBoxes(app, ['Don’t Save', 'Quit']).catch(() => undefined)
      // Quitting is what disposes the ptys, so it happens even if an assertion blew up.
      await app.close()
      await expectCleanExit(app)
    }
    return {
      app,
      window,
      workspaces,
      probePath,
      configDir,
      quitApp,
      close: async () => {
        try {
          await quitApp()
        } finally {
          removeRoot()
        }
      },
      relaunch: async () => {
        await quitApp()
        return await launched()
      },
    }
  }
  return await launched()
}

// `app.process()` throws once Playwright has disposed the app, which a quit does.
const processes = new WeakMap<ElectronApplication, ChildProcess>()

function processOf(app: ElectronApplication): ChildProcess {
  const child = processes.get(app)
  if (child === undefined) throw new Error('the app was not started by launchApp')
  return child
}

/** The process is gone, however it ended. Not evidence of a clean quit: see `expectCleanExit`. */
export function hasExited(app: ElectronApplication): boolean {
  const child = processOf(app)
  return child.exitCode !== null || child.signalCode !== null
}

/**
 * The process ended with code 0 and no signal. A node-pty exit that lands during teardown
 * ends it with SIGABRT, which `hasExited` alone would take for a quit.
 */
export async function expectCleanExit(app: ElectronApplication): Promise<void> {
  await expect.poll(() => hasExited(app), { timeout: 20_000, message: 'the app never quit' }).toBe(true)
  const child = processOf(app)
  expect({ exitCode: child.exitCode, signalCode: child.signalCode }, 'the app did not quit cleanly').toEqual({
    exitCode: 0,
    signalCode: null,
  })
}

/**
 * Replaces `dialog.showMessageBox` in main with one that picks the first button whose label is in
 * `labels`, or the cancel button when none is, and remembers every message it was asked to show.
 * Each call starts a fresh record.
 */
export async function answerMessageBoxes(app: ElectronApplication, labels: readonly string[]): Promise<void> {
  await app.evaluate(({ dialog }, answers) => {
    const record = globalThis as unknown as { stewardMessageBoxes?: string[] }
    record.stewardMessageBoxes = []
    const answer = async (...args: unknown[]) => {
      const options = args.at(-1) as { message: string; buttons?: string[]; cancelId?: number }
      record.stewardMessageBoxes?.push(options.message)
      const index = (options.buttons ?? []).findIndex((button) => answers.includes(button))
      return { response: index >= 0 ? index : (options.cancelId ?? 0), checkboxChecked: false }
    }
    dialog.showMessageBox = answer as typeof dialog.showMessageBox
  }, labels)
}

/** The messages the stubbed `showMessageBox` was asked to show since `answerMessageBoxes`. */
export async function answeredMessageBoxes(app: ElectronApplication): Promise<string[]> {
  return await app.evaluate(() => (globalThis as unknown as { stewardMessageBoxes?: string[] }).stewardMessageBoxes ?? [])
}

/**
 * The system pasteboard is the one thing two spec files running at once actually share, so every
 * test that reads or writes it holds this while it runs. `mkdir` fails rather than succeeds when the
 * directory is already there, and does so atomically, so the directory's existence *is* the lock —
 * no read-then-write to race.
 *
 * The rest is what it takes for a worker killed mid-test not to wedge every later run:
 *
 * - A lock is broken open once its mtime is `LOCK_STALE_MS` old, and a live holder touches that
 *   mtime as it works. So the staleness test means "the holder is gone" rather than "the holder is
 *   slow": the lock is held across `launchApp`, and a cold launch outlives any fixed window.
 * - The heartbeat stops after `LOCK_MAX_HOLD_MS`. A test Playwright abandons at its own timeout
 *   never reaches the release below, and an unbounded heartbeat would keep refreshing that orphaned
 *   lock for the life of the worker. That cap plus `LOCK_STALE_MS` is well inside the 180 s test
 *   timeout, so a test slow enough to have its lock taken is already a test about to fail; the four
 *   that hold it run in one or two seconds.
 * - Breaking open takes the directory away by `rename` first. Two waiters can read the same lock as
 *   stale, and the loser would otherwise delete the lock the winner has just made.
 * - The release removes the lock only while this worker's own marker is still inside it, so a
 *   holder that was wrongly broken open cannot take its successor's lock down with it.
 */
const CLIPBOARD_LOCK = join(tmpdir(), 'steward-e2e-clipboard.lock')
const LOCK_HEARTBEAT_MS = 2_000
const LOCK_STALE_MS = 10_000
const LOCK_MAX_HOLD_MS = 120_000

function breakOpenIfStale(): void {
  const heldSince = statSync(CLIPBOARD_LOCK, { throwIfNoEntry: false })?.mtimeMs
  if (heldSince === undefined || Date.now() - heldSince <= LOCK_STALE_MS) return
  const taken = `${CLIPBOARD_LOCK}.${process.pid}.stale`
  try {
    renameSync(CLIPBOARD_LOCK, taken)
  } catch {
    return
  }
  rmSync(taken, { recursive: true, force: true })
}

export async function withClipboard<T>(body: () => Promise<T>): Promise<T> {
  const marker = join(CLIPBOARD_LOCK, `held-by-${process.pid}`)
  for (;;) {
    try {
      mkdirSync(CLIPBOARD_LOCK)
      break
    } catch (error) {
      // Anything but "someone holds it" is a broken `tmpdir`, and spinning on that reports itself as
      // a test timeout with nothing naming the lock.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      breakOpenIfStale()
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  writeFileSync(marker, '')
  const heartbeatUntil = Date.now() + LOCK_MAX_HOLD_MS
  const heartbeat = setInterval(() => {
    // The marker is the same test the release makes: once a neighbour has broken this lock open and
    // built its own, the path is still there, and touching it would keep *their* lock fresh — which
    // is the wedge this whole mechanism exists to prevent, reached from the other side.
    if (Date.now() > heartbeatUntil || !existsSync(marker)) return
    const now = new Date()
    try {
      utimesSync(CLIPBOARD_LOCK, now, now)
    } catch {
      // Removed between the check and the touch.
    }
  }, LOCK_HEARTBEAT_MS)
  heartbeat.unref()
  try {
    return await body()
  } finally {
    clearInterval(heartbeat)
    if (existsSync(marker)) rmSync(CLIPBOARD_LOCK, { recursive: true, force: true })
  }
}

/** The row for a fixture workspace, found by the name it renders. */
export function workspaceRow(window: Page, name: string): Locator {
  return window.locator('[data-kind="workspace"]').filter({ hasText: name })
}

export function pane(window: Page, kind: PaneKind): Locator {
  const name = kind === 'claude' ? 'Claude' : kind === 'shell' ? 'Shell' : / command$/
  return window.getByRole('region', { name, exact: true, includeHidden: true })
}

/** Every terminal pane of the shown workspace, hidden ones too. */
export function terminalPanes(window: Page): Locator {
  return window.getByRole('region', { name: /^(Claude|Shell|.+ command)$/, includeHidden: true })
}

/**
 * What the pane's xterm has actually rendered — the DOM renderer's rows, not a buffer we asked
 * the app for. A blank cell is drawn as U+00A0, normalised here to a plain space.
 */
export async function paneText(window: Page, kind: PaneKind): Promise<string> {
  const rows = pane(window, kind).locator('.xterm-rows > div')
  const lines = await rows.evaluateAll((elements) => elements.map((element) => element.textContent ?? ''))
  return lines.join('\n').replaceAll('\u00a0', ' ')
}

/**
 * A pane is only doing its job if it is on screen. Every text assertion reads `.xterm-rows`, which
 * a splitter regression that collapses a pane to nothing would leave perfectly readable.
 */
export async function expectPaneVisible(window: Page, kind: PaneKind): Promise<void> {
  const target = pane(window, kind)
  await expect(target).toBeVisible()
  const box = await target.boundingBox()
  if (box === null) throw new Error(`The ${kind} pane has no box`)
  expect(box.width, `the ${kind} pane is ${box.width}px wide`).toBeGreaterThan(0)
  // Not 0: `.terminal-pane` has 4px of top padding and no `box-sizing`, so a pane collapsed to
  // `0fr` still measures 4px tall.
  expect(box.height, `the ${kind} pane is ${box.height}px tall`).toBeGreaterThan(20)
}

export async function expectPaneText(window: Page, kind: PaneKind, needle: string): Promise<void> {
  await expect
    .poll(() => paneText(window, kind), { timeout: 20_000, message: `${kind} pane never showed ${needle}` })
    .toContain(needle)
}

/**
 * `paneText`, but rejoined the way the pty actually sent it rather than the way xterm laid it out.
 * xterm hard-wraps a line too long for the pane at the column edge — no space added, none removed,
 * just a row break in the middle of the text — so a long needle (a full shell command line, say)
 * can straddle two `.xterm-rows` rows and never appear as a `paneText` substring. Each row that
 * stops short of the pane's right edge loses its trailing padding; a row that reaches the edge is
 * kept whole, since a wrapped row ends there and a space in its last cell is real text. The rows
 * are then joined with no separator. Any spec asserting on a line that can be longer than the pane is wide
 * should use this, not `paneText`, for that assertion — it collapses genuine line breaks too, so it
 * is the wrong tool for anything shorter.
 *
 * The edge is measured, not counted: the DOM renderer draws a row only up to its last cell with
 * content or a background, so a row's characters cannot say whether the row is full. Its drawn width against `.xterm-screen`
 * can.
 */
export async function unwrappedPaneText(window: Page, kind: PaneKind): Promise<string> {
  return pane(window, kind)
    .locator('.xterm-screen')
    .evaluate((screen) => {
      const screenRight = screen.getBoundingClientRect().right
      const range = document.createRange()
      return [...screen.querySelectorAll('.xterm-rows > div')]
        .map((row) => {
          const text = (row.textContent ?? '').replaceAll('\u00a0', ' ')
          if (text.length === 0) return ''
          range.selectNodeContents(row)
          const box = range.getBoundingClientRect()
          const cellWidth = box.width / text.length
          return screenRight - box.right < cellWidth / 2 ? text : text.replace(/ +$/, '')
        })
        .join('')
    })
}

export async function expectPaneTextUnwrapped(window: Page, kind: PaneKind, needle: string): Promise<void> {
  await expect
    .poll(() => unwrappedPaneText(window, kind), {
      timeout: 20_000,
      message: `${kind} pane never showed ${needle} (unwrapped)`,
    })
    .toContain(needle)
}

/** Focuses a pane through xterm's own textarea, so nothing is selected as a side effect. */
export async function focusPane(window: Page, kind: PaneKind): Promise<void> {
  await pane(window, kind).locator('.xterm-helper-textarea').focus()
}

/**
 * Types a command into a pane and waits for the shell to run it. The wait is on the pane having
 * printed something first: `SessionManager` uses the same first-output signal before it types the
 * claude command line, because writing into a shell that has not started yet races its startup.
 */
export async function runInPane(window: Page, kind: PaneKind, command: string): Promise<void> {
  await expect
    .poll(() => paneText(window, kind), { timeout: 20_000, message: `${kind} pane printed nothing` })
    .not.toMatch(/^\s*$/)
  await focusPane(window, kind)
  await window.keyboard.type(command)
  await window.keyboard.press('Enter')
}

/**
 * Clicks a menu item by its label path, e.g. `['File', 'Save']`. It goes through the main process
 * because a menu accelerator is a native key equivalent: the keystrokes Playwright injects arrive
 * in the renderer through CDP, below the layer that would ever consult the menu bar. Electron's own
 * `MenuItem.click` wrapper is called, so a checkbox item flips exactly as clicking it does — and
 * that flip is the value the two View toggles send. Returns the item's `checked` afterwards.
 */
export async function clickMenuItem(app: ElectronApplication, labels: readonly string[]): Promise<boolean> {
  return await app.evaluate(({ Menu, BrowserWindow }, path) => {
    const menu = Menu.getApplicationMenu()
    if (menu === null) throw new Error('The application menu has not been built')
    let items = menu.items
    let item: (typeof items)[number] | undefined
    for (const label of path) {
      item = items.find((candidate) => candidate.label === label)
      if (item === undefined) throw new Error(`No menu item ${path.join(' > ')}`)
      items = item.submenu?.items ?? []
    }
    if (item === undefined) throw new Error('An empty menu path names no item')
    const win = BrowserWindow.getAllWindows()[0]
    if (win === undefined) throw new Error('No BrowserWindow is open')
    item.click(undefined, win, undefined)
    return item.checked
  }, labels)
}

/**
 * Drags the viewer/terminals divider as far right as it goes, leaving the viewer column at its
 * `MIN_VIEWER_PX` minimum and the terminals column as wide as the window allows. Two specs want
 * opposite ends of the same gesture: one measures the alert at the narrowest the viewer gets, the
 * other needs a terminal wide enough to click past column 95.
 *
 * Right, not left: the inner splitter is `terminals | divider | viewerColumn`, so the divider sits
 * on the viewer's leading edge and dragging it away from the terminals is what shrinks the viewer.
 */
export async function narrowViewerToMinimum(window: Page): Promise<void> {
  // Named by the column it moves rather than by position: the outer divider, which splits the file
  // tree off, is not there at all when the tree is hidden.
  const divider = window.locator('.splitter__divider:has(+ .workspace-columns__viewer-column)')
  const grip = await divider.boundingBox()
  if (grip === null) throw new Error('The viewer/terminals divider has no box')
  const y = grip.y + grip.height / 2
  await window.mouse.move(grip.x + grip.width / 2, y)
  await window.mouse.down()
  // Overshoot rather than ask for the window's width: `electron.launch()` builds its context with
  // `noDefaultViewport`, so `viewportSize()` is always null here. The splitter clamps the ratio
  // itself, so a target past the edge lands on the minimum — as the Monaco slider drag does.
  await window.mouse.move(grip.x + 2000, y, { steps: 8 })
  await window.mouse.up()
}

/**
 * What a theme token resolves to in the running window, as a computed `rgb(...)`. Specs compare
 * against this rather than a hex code of their own: the palette lives in `theme.css`, and a retint
 * should not be a test edit. It still catches a stylesheet that never loaded — the token then
 * resolves to nothing and the probe reads back the initial colour instead.
 */
export async function tokenColor(window: Page, token: string): Promise<string> {
  return await window.evaluate((name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    document.body.append(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }, token)
}

/** Main's `shell.openExternal`, replaced so a followed link is recorded instead of opening the system browser. */
export async function stubOpenExternal(app: ElectronApplication): Promise<void> {
  const replaced = await app.evaluate(({ shell }) => {
    const store = globalThis as { __stewardOpened?: string[] }
    store.__stewardOpened = []
    const stub = async (url: string): Promise<void> => {
      store.__stewardOpened!.push(url)
    }
    ;(shell as { openExternal: unknown }).openExternal = stub
    return shell.openExternal === stub
  })
  expect(replaced, 'shell.openExternal could not be replaced, so following an external link would open a real browser').toBe(true)
}

export async function openedExternally(app: ElectronApplication): Promise<string[]> {
  return await app.evaluate(() => (globalThis as { __stewardOpened?: string[] }).__stewardOpened ?? [])
}

/** Writes `edit.txt` in a fixture workspace, opens it, types into it, and waits for the dirty dot. Returns its path. */
export async function editFile(launched: LaunchedApp, workspace: { id: string; name: string }): Promise<string> {
  const { window } = launched
  const path = join(workspacePath(launched.workspaces, workspace.id), 'edit.txt')
  writeFileSync(path, 'original', 'utf8')
  await workspaceRow(window, workspace.name).click()
  await window.getByRole('tree').locator(`[data-path="${path}"]`).getByText('edit.txt', { exact: true }).click()
  await expect(window.locator('.editor-pane .monaco-editor')).toBeVisible()
  await expect.poll(() => window.locator('.editor-pane .view-line').first().textContent()).toContain('original')
  await window.locator('.editor-pane .view-line').first().click()
  await window.keyboard.press('End')
  await window.keyboard.type('-EDITED')
  await expect(window.getByRole('tab').getByRole('img', { name: 'Unsaved changes' })).toHaveCount(1)
  return path
}
