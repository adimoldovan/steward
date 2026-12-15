import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { ipcMain } from 'electron'
import {
  WorktreeFlows,
  type ExistingWorktreeChoice,
  type NewWorktreeSource,
  type WorktreeFlowDeps,
  type WorktreeFlowsState,
  type WorktreeGit,
  type WorktreeIssue,
  type WorktreePullRequest,
  type WorktreeStore,
} from '../shared/worktreeFlows.ts'
import {
  unaddedWorktrees,
  usedWorktreeNamesForPlainParent,
  usedWorktreeNamesForRepo,
} from '../shared/newWorktreeSheet.ts'
import { generate, isValid as isValidWorktreeName } from '../shared/worktreeName.ts'
import { CONFIG_ERROR_HINT, toReferenceDate } from '../shared/configFile.ts'
import { bridgeRoot } from '../shared/remoteShell.ts'
import { issueIDForWorktree, startCommand } from '../shared/startCommands.ts'
import {
  allWorktreesOf,
  expandTilde,
  expiredArchivedIDs,
  isArchived,
  isGitBackedWorktree,
  isPurgeableArchive,
  worktreesOf,
  type Workspace,
} from '../shared/workspace.ts'
import type { ExistingWorktreesResult } from '../shared/gitWorktree.ts'
import { deleteActivityLog } from './activityLog.ts'
import { mutateWorkspaces, readStartCommands, readWorkspaces, readWorktreesFolder, evictWorktreeState } from './configStore.ts'
import { confirmPermanentWorktreeDelete } from './confirmRemoveWorkspace.ts'
import { guardGate, type UnsavedDeps } from './quitGuard.ts'
import { gitQueue } from './git.ts'
import { MAX_CONCURRENT_CLI_RUNS, runCli } from './cli.ts'
import { Semaphore } from './semaphore.ts'
import { ARCHIVE_COMMAND_TIMEOUT_MS, archiveCommandLine, archiveFailureMessage } from '../shared/archiveCommand.ts'
import { resolveCommand } from '../shared/workspaceMutations.ts'
import {
  addPullRequestWorktree,
  addWorktree,
  bridgeMissingMessage,
  bridgeUnreachableMessage,
  currentBranch,
  existingBranchNames,
  existingWorktrees,
  hasUncommittedChanges,
  notABridgePathMessage,
  remoteBridgeProbe,
  removeWorktree,
  renameBranch,
  type BridgeProbe,
} from './gitWorktree.ts'
import { ensureSpace, mostRecentSessionID, removeSpace, seedSpace } from './claudeSpaces.ts'
import type { SessionManager } from './sessions.ts'

/**
 * `WorktreeFlows`'s main-process half: every effect the shared, pure flows module takes as
 * an injected seam, bound to a real config store, real git, real Claude sidecars and real dialogs —
 * plus the IPC channels and the one push that put it on the bus. Ships no UI: the "+" button, the
 * rename sheet, the row spinner and the archive/delete surfaces all consume
 * exactly these channels.
 */

async function hasDotGit(path: string): Promise<boolean> {
  try {
    await stat(join(path, '.git'))
    return true
  } catch {
    return false
  }
}

async function createDirectory(path: string): Promise<string | null> {
  try {
    await mkdir(path, { recursive: true })
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/** `realpath`, falling back to its argument. Synchronous — see `WorktreeFlowDeps.resolvePath`'s doc. */
function resolvePath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** `readdir`, resolved to `[]` for a container that was never made or is already gone. */
async function readContainer(path: string): Promise<readonly string[]> {
  try {
    return await readdir(path)
  } catch {
    return []
  }
}

/** Its own slots: a slow stop must not hold up the `gh` and `fizzy` polls behind the app-wide limiter. */
const archiveCommandLimiter = new Semaphore(MAX_CONCURRENT_CLI_RUNS)

/** Logged under the parent, because the archive deletes the worktree's own log. */
async function runArchiveCommand(worktree: Workspace, command: string): Promise<string | null> {
  const home = homedir()
  const cwd = expandTilde(worktree.path, home)
  const result = await readWorkspaces()
  const parent = result.ok ? result.workspaces.find((candidate) => candidate.id === worktree.parentID) : undefined
  const outcome = await runCli(archiveCommandLine(command, resolveCommand(worktree.remoteCommand), cwd), cwd, {
    timeoutMs: ARCHIVE_COMMAND_TIMEOUT_MS,
    limiter: archiveCommandLimiter,
    attributedTo: parent === undefined ? undefined : expandTilde(parent.path, home),
  })
  return archiveFailureMessage(worktree.name, outcome)
}

/** The three boundary handlers' refusal for a config `readWorkspaces()` could not parse, built on
 *  the shared hint so it cannot drift from the sidebar banner's wording for the same condition. */
const CONFIG_UNREADABLE = `Couldn't read the workspace list. ${CONFIG_ERROR_HINT}`

/**
 * The used-name set a repo's Blank tab and the ⇧-click quick create both validate against. Not
 * `gitQueue`-wrapped: `existingBranchNames` only reads, the same "reads aren't serialized, only
 * writes contend for `.git/index.lock`" rule `ipc.ts`'s own `git:diff` already follows.
 */
async function usedNamesForRepo(list: readonly Workspace[], parent: Workspace, repoPath: string): Promise<Set<string>> {
  return usedWorktreeNamesForRepo(
    parent,
    worktreesOf(list, parent.id),
    repoPath,
    await readWorktreesFolder(),
    existingBranchNames,
    readContainer,
  )
}

/**
 * `WorktreeFlowDeps.store`, bound to Steward's own `configStore.ts`. `read` collapses a parse
 * failure to `null` rather than `[]` — an empty list reads as "no workspaces" and would let a
 * mutation write over a config it couldn't actually parse. `mutate` carries only `.outcome`
 * through: `'refused'` (the mutation itself declined) and `'failed'` (the config couldn't be
 * written) are kept distinct, never folded into one falsy result.
 */
export function worktreeStore(): WorktreeStore {
  return {
    async read() {
      const result = await readWorkspaces()
      return result.ok ? result.workspaces : null
    },
    async mutate(apply) {
      const outcome = await mutateWorkspaces(apply)
      return outcome.outcome
    },
  }
}

/**
 * Every `git.*` call handed to `WorktreeFlows` but the remove wrapped in `gitQueue.run`, per
 * `WorktreeGit`'s own doc comment: a worktree add racing a stage, a discard or a pull would otherwise
 * contend on the same `.git/index.lock` and fail with a message the user has no way to act on.
 */
export function queuedWorktreeGit(): WorktreeGit {
  return {
    addWorktree: (branch, worktreePath, repo, newBranch) =>
      gitQueue.run(() => addWorktree(branch, worktreePath, repo, newBranch)),
    // Queued whole, `gh` step included: `gh pr checkout` fetches and writes refs in the shared repo,
    // the same class of write `ipc.ts` already queues for fetch and pull.
    addPullRequestWorktree: (number, worktreePath, repo, gh, remoteCommand, repository) =>
      gitQueue.run(() => addPullRequestWorktree(number, worktreePath, repo, gh, remoteCommand, repository)),
    // Not queued: a remove can run for minutes (`REMOVE_TIMEOUT_MS`), and every other write in the
    // app would wait behind it. It never takes the shared `.git/index.lock` — it deletes the
    // worktree's folder and its own `.git/worktrees/<name>` — and nothing else writes to a worktree
    // being archived away or rolled back.
    removeWorktree: (worktreePath, repo, force) => removeWorktree(worktreePath, repo, force),
    hasUncommittedChanges: (worktreePath) => gitQueue.run(() => hasUncommittedChanges(worktreePath)),
    existingBranchNames: (repo) => gitQueue.run(() => existingBranchNames(repo)),
    renameBranch: (oldName, newName, repo) => gitQueue.run(() => renameBranch(oldName, newName, repo)),
    currentBranch: (worktreePath) => gitQueue.run(() => currentBranch(worktreePath)),
  }
}

/**
 * Composes `remoteBridgeRefusal` from the bridge-path classifier and the probe: the classification
 * and every word of the wording are `gitWorktree.ts`'s and `remoteShell.ts`'s; what's here is the
 * mapping from probe outcome to message, and returning `null` on the fine path. `probe` is injected
 * so the composition is table-tested with a fake, never a real shell spawn.
 */
export function composeRemoteBridgeRefusal(
  probe: (macPath: string, remote: string) => Promise<BridgeProbe>,
): (parentName: string, expandedPath: string, remote: string) => Promise<string | null> {
  return async (parentName, expandedPath, remote) => {
    const bridge = bridgeRoot(expandedPath)
    if (bridge === null) return notABridgePathMessage(parentName, expandedPath, remote)
    const result = await probe(expandedPath, remote)
    switch (result.type) {
      case 'ready':
        return null
      case 'missing':
        return bridgeMissingMessage(parentName, bridge, remote)
      case 'unreachable':
        return bridgeUnreachableMessage(parentName, bridge, remote, result.detail)
    }
  }
}

/** A name the flows join into a path, so a renderer's `../x` must never get that far. */
function isName(value: unknown): value is string {
  return typeof value === 'string' && isValidWorktreeName(value)
}

function isWorktreeIssue(value: unknown): value is WorktreeIssue {
  return typeof value === 'object' && value !== null && isName((value as Record<string, unknown>).worktreeName)
}

/** Strict, because it goes into a shell line (`pullRequestCheckoutCommand`). */
function isRepository(value: unknown): value is string {
  return typeof value === 'string' && /^[\w-]+\/[\w.-]+$/.test(value)
}

function isWorktreePullRequest(value: unknown): value is WorktreePullRequest {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return (
    Number.isSafeInteger(candidate.number) &&
    (candidate.number as number) > 0 &&
    isName(candidate.worktreeName) &&
    (candidate.repository === undefined || isRepository(candidate.repository))
  )
}

function isExistingWorktreeChoice(value: unknown): value is ExistingWorktreeChoice {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.path === 'string' && (candidate.branch === null || typeof candidate.branch === 'string')
}

/** Validated, not trusted: the renderer's own `NewWorktreeSource`, round-tripped through structured clone. */
export function validateNewWorktreeSource(value: unknown): NewWorktreeSource | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  switch (candidate.kind) {
    case 'blank':
      return isName(candidate.name) ? { kind: 'blank', name: candidate.name } : null
    case 'prompt':
      return isName(candidate.name) && typeof candidate.contents === 'string'
        ? { kind: 'prompt', name: candidate.name, contents: candidate.contents }
        : null
    case 'issue':
      return isWorktreeIssue(candidate.issue) ? { kind: 'issue', issue: candidate.issue } : null
    case 'pullRequest':
      return isWorktreePullRequest(candidate.pullRequest)
        ? { kind: 'pullRequest', pullRequest: candidate.pullRequest }
        : null
    case 'existing':
      return isExistingWorktreeChoice(candidate.worktree) ? { kind: 'existing', worktree: candidate.worktree } : null
    default:
      return null
  }
}

/** `WorktreeFlows`'s observable getters, arrayified for the wire. Takes the getters structurally
 *  (not the concrete class) so the mapping is tested with a plain fixture, no `WorktreeFlows` to
 *  drive into a particular in-flight state. */
export function pushPayload(flows: {
  readonly creatingParentIDs: ReadonlySet<string>
  readonly renamingIDs: ReadonlySet<string>
  readonly archivingIDs: ReadonlySet<string>
  readonly removingIDs: ReadonlySet<string>
  readonly errors: readonly string[]
  readonly errorForceDeleteID: string | null
  readonly confirmingDirtyArchive: Workspace | null
}): WorktreeFlowsState {
  return {
    creatingParentIDs: [...flows.creatingParentIDs],
    renamingIDs: [...flows.renamingIDs],
    archivingIDs: [...flows.archivingIDs],
    removingIDs: [...flows.removingIDs],
    errors: [...flows.errors],
    errorForceDeleteID: flows.errorForceDeleteID,
    confirmingDirtyArchive: flows.confirmingDirtyArchive,
  }
}

/**
 * One pass of the archive auto-purge: every archived worktree past its retention window is
 * permanently deleted, forced and silent (`WorktreeFlows.purgeExpiredArchives`). Called once at
 * registration and again on every foreground return.
 *
 * `now` is in **reference-date seconds**, the unit `archivedAt` is stamped in — a `Date.now()`
 * reading here would put every archive some 31 years past its deadline and force-delete the lot.
 *
 * Nothing expired means nothing to do: the flows' own purge would re-read the config for an empty
 * list, and this runs on every foreground return where that is the ordinary case.
 */
export async function runArchivePurge(
  flows: { purgeExpiredArchives(expiredIDs: readonly string[]): Promise<void> },
  now: number = toReferenceDate(Date.now()),
): Promise<void> {
  const result = await readWorkspaces()
  if (!result.ok) return
  const expired = expiredArchivedIDs(result.workspaces, now)
  if (expired.length === 0) return
  await flows.purgeExpiredArchives(expired)
}

/**
 * Give a worktree made outside the app — by `git worktree add` in a terminal, or by an agent's
 * handover — a row under `parentID`, in the background and without an error dialog, as the
 * Existing tab would. A path that already has a row, archived ones included, is left alone, so an
 * archived worktree is not unarchived behind the user's back. Skipped too: a path under a hidden
 * directory, where tools such as Claude Code and Codex keep throwaway agent worktrees that would
 * leave dead rows behind, and a remote parent, whose VM-side worktrees hold VM paths the Mac cannot
 * open. Only a hidden directory below the folder that holds the repo counts, and not the
 * worktree's own folder beside the repo, so `~/.dotfiles` and a repo kept under it still have their
 * worktrees adopted. `expectHandover` is told the path only when this
 * call added the row — not when the app's own creation, queued ahead, made it — so only an adopted
 * worktree's `handover.md` is ever picked up.
 */
export async function adoptNewWorktree(
  flows: {
    openExistingWorktree(worktree: ExistingWorktreeChoice, parent: Workspace, background: boolean, quiet: boolean): Promise<boolean>
  },
  expectHandover: (path: string) => void,
  parentID: string,
  path: string,
): Promise<void> {
  const result = await readWorkspaces()
  if (!result.ok) return
  const parent = result.workspaces.find((candidate) => candidate.id === parentID)
  if (parent === undefined || parent.remoteCommand !== null) return
  const home = homedir()
  const repo = resolvePath(expandTilde(parent.path, home))
  const above = dirname(repo)
  let segments = (path.startsWith(`${above}/`) ? path.slice(above.length) : path).split('/')
  if (segments[1]?.startsWith(basename(repo))) segments = segments.slice(2)
  if (segments.some((segment) => segment.startsWith('.')) || !(await hasDotGit(path))) return
  const unadded = unaddedWorktrees({ type: 'worktrees', worktrees: [{ path, branch: null }] }, result.workspaces, home, resolvePath)
  if (unadded.type !== 'worktrees' || unadded.worktrees.length === 0) return
  if (await flows.openExistingWorktree({ path, branch: null }, parent, true, true)) expectHandover(resolvePath(path))
}

/**
 * An adopted worktree spawns nothing until it is selected, so its armed pickup would wait for a
 * click. The handover skill writes `handover.md` only after `git worktree add`, so this waits for
 * the file, asks `ready`, then opens the worktree's panes, and the claude spawn sends
 * the Handover Command. A worktree that never gets the file, or that left the sidebar meanwhile, is
 * left closed.
 */
export async function startAdoptedHandover(
  path: string,
  ready: () => Promise<boolean>,
  open: (workspace: Workspace, all: readonly Workspace[]) => void,
  { tries = 120, interval = 1000 } = {},
): Promise<void> {
  // ponytail: polls once a second for two minutes; watch the folder if a slower writer shows up.
  for (let i = 0; !existsSync(join(path, 'handover.md')); i++) {
    if (i >= tries) return
    await delay(interval)
  }
  if (!(await ready())) return
  const result = await readWorkspaces()
  if (!result.ok) return
  const home = homedir()
  const workspace = result.workspaces.find((candidate) => resolvePath(expandTilde(candidate.path, home)) === path)
  if (workspace === undefined || isArchived(workspace)) return
  open(workspace, result.workspaces)
}

function startName(source: NewWorktreeSource): string {
  if (source.kind === 'issue') return source.issue.worktreeName
  return source.kind === 'pullRequest' ? source.pullRequest.worktreeName : ''
}

/** Archived rows count: git would refuse their folder all the same. */
async function hasWorktreeNamed(parentID: string, name: string): Promise<boolean> {
  const result = await readWorkspaces()
  return result.ok && allWorktreesOf(result.workspaces, parentID).some((child) => child.name === name)
}

/** The start command and its id, typed into a new issue or PR worktree's Claude and submitted. */
async function startLine(source: NewWorktreeSource): Promise<string | null> {
  const commands = await readStartCommands()
  if (source.kind === 'pullRequest') return `${startCommand(commands, 'pullRequest')} ${source.pullRequest.number}`
  if (source.kind !== 'issue') return null
  const id = issueIDForWorktree(source.issue.worktreeName)
  return id === null ? null : `${startCommand(commands, 'issue')} ${id}`
}

/**
 * Build the deps object, construct `WorktreeFlows`, and register its IPC surface: eight channels
 * (`worktrees:create`, `worktrees:quickCreate`, `worktrees:rename`, `worktrees:usedNames`,
 * `worktrees:existing`, `worktrees:archive`, `worktrees:delete`, `worktrees:advanceDirtyArchive`)
 * plus the push (`worktrees:state`) and its `worktrees:dismissError`.
 *
 * `sessions`, `refreshBranches`, `broadcast` and `unsaved` are the four things this module cannot
 * reach on its own — the session manager `ipc.ts` already owns, the branch-cache nudge it already
 * defines, the one broadcaster every channel in `ipc.ts` shares, and the renderer's unsaved buffers.
 */
export function registerWorktreeHandlers(
  sessions: SessionManager,
  refreshBranches: () => Promise<void>,
  broadcast: (channel: string, ...args: unknown[]) => void,
  unsaved: () => UnsavedDeps,
): WorktreeFlows {
  const home = homedir()

  const deps: WorktreeFlowDeps = {
    store: worktreeStore(),
    git: queuedWorktreeGit(),
    home,
    newID: () => randomUUID(),
    hasDotGit,
    createDirectory,
    directoryExists,
    resolvePath,
    worktreesFolder: readWorktreesFolder,
    remoteBridgeRefusal: composeRemoteBridgeRefusal(remoteBridgeProbe),
    evictSession: (id) => {
      sessions.evictWorkspace(id)
      sessions.forgetSeed(id)
    },
    runArchiveCommand,
    deleteActivityLog,
    evictPersistedState: (id) => {
      evictWorktreeState(id)
      // The renderer's own half of the eviction: the deleted worktree's buffers, its name and its
      // browser guests. Here rather than at the call site, so both delete routes get it.
      broadcast('workspaces:evicted', id)
    },
    seedClaudeInput: (workspace, contents, submit) => sessions.seed(workspace.id, contents, submit, 'paste'),
    // The fourth guard on the one gate: this prompt asks about the same buffers the quit
    // guard does, so the two must never stand open together. A held gate answers `false`, which the
    // flow reads as a decline and deletes nothing. The forced purge never gets here.
    confirmPermanentDelete: (id) => guardGate.run(() => confirmPermanentDelete(id, unsaved()), false),
    ensureSpace: (id, sessionID) => ensureSpace(id, sessionID),
    seedSpace: (id, sessionID) => seedSpace(id, sessionID),
    removeSpace: (id) => removeSpace(id),
    mostRecentClaudeSessionID: (cwd) => mostRecentSessionID(cwd),
    onSelect: (id) => broadcast('workspaces:select', id),
    onBranchRenamed: () => void refreshBranches(),
  }

  const flows = new WorktreeFlows(deps)
  flows.onChange(() => broadcast('worktrees:state', pushPayload(flows)))

  // Every boundary handler below returns the refusal message, or `null` on success — the same
  // convention `createDirectory` uses above — so a click that finds nothing to act on is never
  // silent: the renderer has a message to show instead of a button that appears to do nothing.
  ipcMain.handle(
    'worktrees:create',
    async (
      _event,
      parentID: unknown,
      sourceRaw: unknown,
      folder: unknown,
      background: unknown,
      start: unknown,
    ): Promise<string | null> => {
      if (
        typeof parentID !== 'string' ||
        typeof folder !== 'string' ||
        typeof background !== 'boolean' ||
        (start !== undefined && typeof start !== 'boolean')
      ) {
        return "Can't create a worktree: invalid request."
      }
      const source = validateNewWorktreeSource(sourceRaw)
      if (source === null) return "Can't create a worktree: invalid request."
      const result = await readWorkspaces()
      if (!result.ok) return CONFIG_UNREADABLE
      const parent = result.workspaces.find((candidate) => candidate.id === parentID)
      if (parent === undefined) return "Can't create a worktree: unknown workspace."
      const line = start === true ? await startLine(source) : null
      // Sent only to a worktree this click makes: one already there may hold a conversation under way.
      if (line !== null && (await hasWorktreeNamed(parent.id, startName(source)))) {
        return `${startName(source)} already has a worktree, so nothing was sent to Claude.`
      }
      // A background worktree spawns nothing until it is selected, so its panes are opened here.
      let created = false
      const onCreated =
        line === null
          ? undefined
          : (child: Workspace): void => {
              created = true
              void readWorkspaces().then((fresh) => {
                if (!fresh.ok) return
                const current = fresh.workspaces.find((candidate) => candidate.id === child.id)
                if (current === undefined || isArchived(current)) return
                sessions.open(current, fresh.workspaces)
                sessions.seed(current.id, line, true)
              })
            }
      await flows.createWorktree(source, folder, parent, background, onCreated)
      // A click queued behind another creation of the same name finds that one's worktree instead.
      if (line !== null && !created && (await hasWorktreeNamed(parent.id, startName(source)))) {
        return `${startName(source)} already has a worktree, so nothing was sent to Claude.`
      }
      return null
    },
  )

  // The whole ⇧-click quick-create path lives here, behind one channel, not split across the IPC
  // boundary: the generator needs the used-name set, which needs a git call, so the renderer keeps
  // only the sheet-or-not decision and pays no round trip for names it does nothing else with.
  // A second ⇧-click on one parent while the first is still running is dropped, not queued: it
  // would make a second worktree nobody asked for.
  const quickCreating = new Set<string>()
  ipcMain.handle('worktrees:quickCreate', async (_event, parentID: unknown): Promise<string | null> => {
    if (typeof parentID !== 'string') return "Can't create a worktree: invalid request."
    if (quickCreating.has(parentID)) return null
    quickCreating.add(parentID)
    try {
      const result = await readWorkspaces()
      if (!result.ok) return CONFIG_UNREADABLE
      const parent = result.workspaces.find((candidate) => candidate.id === parentID)
      if (parent === undefined) return "Can't create a worktree: unknown workspace."
      const parentPath = expandTilde(parent.path, home)
      if (await hasDotGit(parentPath)) {
        await flows.createBlankWorktree(async (queued) => {
          const fresh = await readWorkspaces()
          const list = fresh.ok ? fresh.workspaces : result.workspaces
          return generate(await usedNamesForRepo(list, queued, expandTilde(queued.path, home)))
        }, parent)
      } else {
        await flows.quickCreatePlainWorktree(parent)
      }
      return null
    } finally {
      quickCreating.delete(parentID)
    }
  })

  ipcMain.handle('worktrees:rename', async (_event, id: unknown, newName: unknown): Promise<string | null> => {
    if (typeof id !== 'string' || typeof newName !== 'string') return "Can't rename the branch: invalid request."
    const result = await readWorkspaces()
    if (!result.ok) return CONFIG_UNREADABLE
    const worktree = result.workspaces.find((candidate) => candidate.id === id)
    if (worktree === undefined) return "Can't rename the branch: unknown workspace."
    await flows.renameBranch(worktree, newName)
    return null
  })

  // `null` here is not "nothing is taken" — `UsedNames`'s own doc draws that line — so a config
  // that couldn't be read or an unknown parent must not collapse to `[]`, which the Blank tab would
  // read as every name being free.
  ipcMain.handle('worktrees:usedNames', async (_event, parentID: unknown): Promise<string[] | null> => {
    if (typeof parentID !== 'string') return null
    const result = await readWorkspaces()
    if (!result.ok) return null
    const parent = result.workspaces.find((candidate) => candidate.id === parentID)
    if (parent === undefined) return null
    const parentPath = expandTilde(parent.path, home)
    if (await hasDotGit(parentPath)) {
      return [...(await usedNamesForRepo(result.workspaces, parent, parentPath))]
    }
    return [...usedWorktreeNamesForPlainParent(allWorktreesOf(result.workspaces, parent.id))]
  })

  ipcMain.handle('worktrees:existing', async (_event, parentID: unknown): Promise<ExistingWorktreesResult> => {
    const unavailable: ExistingWorktreesResult = { type: 'unavailable', message: 'Unknown workspace.' }
    if (typeof parentID !== 'string') return unavailable
    const result = await readWorkspaces()
    if (!result.ok) return unavailable
    const parent = result.workspaces.find((candidate) => candidate.id === parentID)
    if (parent === undefined) return unavailable
    const repo = expandTilde(parent.path, home)
    const found = await existingWorktrees(repo)
    return unaddedWorktrees(found, result.workspaces, home, resolvePath)
  })

  // `commit` is the dirty-archive confirmation's Archive button rather than a fourth channel: what
  // it asks for is the *same* archive, past the check that stopped it, so one channel keeps the two
  // halves from drifting. It advances the queue and commits in one call — the renderer cannot do
  // that in two, because the second would race the push that unmounts its own overlay. The queue
  // advances first, so the overlay closes at once and the row's spinner covers the archive command.
  ipcMain.handle('worktrees:archive', async (_event, id: unknown, commit: unknown): Promise<string | null> => {
    if (typeof id !== 'string') return "Can't archive the worktree: invalid request."
    const result = await readWorkspaces()
    if (!result.ok) return CONFIG_UNREADABLE
    const worktree = result.workspaces.find((candidate) => candidate.id === id)
    if (worktree === undefined) return "Can't archive the worktree: unknown workspace."
    if (commit === true) {
      // A second click on a closing overlay must not dismiss the next worktree's prompt unanswered.
      if (flows.confirmingDirtyArchive?.id === id) flows.advanceDirtyArchiveQueue()
      await flows.commitArchive(worktree)
      return null
    }
    await flows.archiveWorktree(worktree)
    return null
  })

  ipcMain.handle('worktrees:delete', async (_event, id: unknown, force: unknown): Promise<string | null> => {
    if (typeof id !== 'string') return "Can't delete the worktree: invalid request."
    const result = await readWorkspaces()
    if (!result.ok) return CONFIG_UNREADABLE
    const worktree = result.workspaces.find((candidate) => candidate.id === id)
    if (worktree === undefined) return "Can't delete the worktree: unknown workspace."
    if (!isPurgeableArchive(worktree)) return "Can't delete the worktree: not an archived worktree."
    // Forced only from the alert of a delete that git refused: that alert is the confirmation.
    if (force === true && !flows.takeForceDeleteOffer(id)) return "Can't force delete the worktree: nothing offered it."
    await flows.permanentlyDeleteWorktree(worktree, force === true)
    return null
  })

  // A send, not an invoke: dismissing a confirmation has nothing to refuse and nothing to report.
  ipcMain.on('worktrees:advanceDirtyArchive', () => flows.advanceDirtyArchiveQueue())

  ipcMain.on('worktrees:dismissError', () => flows.dismissError())

  return flows
}

/** The interactive permanent delete's confirmation, for a worktree still in the list. The purge never asks. */
async function confirmPermanentDelete(id: string, unsaved: UnsavedDeps): Promise<boolean> {
  const result = await readWorkspaces()
  if (!result.ok) return false
  const worktree = result.workspaces.find((candidate) => candidate.id === id)
  if (worktree === undefined) return false
  // The same predicate the flow routes on: only a git-backed worktree reaches `git worktree remove`.
  return confirmPermanentWorktreeDelete(unsaved, id, isGitBackedWorktree(worktree))
}
