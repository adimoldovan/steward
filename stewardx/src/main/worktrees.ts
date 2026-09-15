import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BrowserWindow, dialog, ipcMain } from 'electron'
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
import { generate } from '../shared/worktreeName.ts'
import { bridgeRoot } from '../shared/remoteShell.ts'
import { sessionKey } from '../shared/session.ts'
import { allWorktreesOf, expandTilde, worktreesOf, type Workspace } from '../shared/workspace.ts'
import type { ExistingWorktreesResult } from '../shared/gitWorktree.ts'
import { mutateWorkspaces, readWorkspaces, evictWorktreeState } from './configStore.ts'
import { showMessageBoxIn } from './dialog.ts'
import { gitQueue } from './git.ts'
import {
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
 * `WorktreeFlows`'s main-process half (Task 9): every effect the shared, pure flows module takes as
 * an injected seam, bound to a real config store, real git, real Claude sidecars and real dialogs —
 * plus the five IPC channels and the one push that put it on the bus. Ships no UI: the "+" button,
 * the rename sheet and the row spinner are Task 9b's, and consume exactly these channels.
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

/**
 * The three boundary handlers' refusal for a config `readWorkspaces()` could not parse — the same
 * condition the sidebar's own banner names, in the same words, so a user who hits it once recognizes
 * it the second time.
 */
const CONFIG_UNREADABLE =
  "Couldn't read the workspace list. Fix ~/.config/stewardx/workspaces.json, or use File ▸ Re-import from Steward."

/**
 * The used-name set a repo's Blank tab and the ⇧-click quick create both validate against. Not
 * `gitQueue`-wrapped: `existingBranchNames` only reads, the same "reads aren't serialized, only
 * writes contend for `.git/index.lock`" rule `ipc.ts`'s own `git:diff` already follows.
 */
async function usedNamesForRepo(list: readonly Workspace[], parent: Workspace, repoPath: string): Promise<Set<string>> {
  return usedWorktreeNamesForRepo(worktreesOf(list, parent.id), repoPath, existingBranchNames, readContainer)
}

/**
 * `WorktreeFlowDeps.store`, bound to StewardX's own `configStore.ts`. `read` collapses a parse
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
 * Every `git.*` call handed to `WorktreeFlows` wrapped in `gitQueue.run`, per `WorktreeGit`'s own
 * doc comment: a worktree add or remove racing a stage, a discard or a pull would otherwise contend
 * on the same `.git/index.lock` and fail with a message the user has no way to act on.
 */
export function queuedWorktreeGit(): WorktreeGit {
  return {
    addWorktree: (branch, worktreePath, repo, newBranch) =>
      gitQueue.run(() => addWorktree(branch, worktreePath, repo, newBranch)),
    removeWorktree: (worktreePath, repo, force) => gitQueue.run(() => removeWorktree(worktreePath, repo, force)),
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

function isWorktreeIssue(value: unknown): value is WorktreeIssue {
  return typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>).worktreeName === 'string'
}

function isWorktreePullRequest(value: unknown): value is WorktreePullRequest {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.number === 'number' && typeof candidate.worktreeName === 'string'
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
      return typeof candidate.name === 'string' ? { kind: 'blank', name: candidate.name } : null
    case 'prompt':
      return typeof candidate.name === 'string' && typeof candidate.contents === 'string'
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
}): WorktreeFlowsState {
  return {
    creatingParentIDs: [...flows.creatingParentIDs],
    renamingIDs: [...flows.renamingIDs],
    archivingIDs: [...flows.archivingIDs],
    removingIDs: [...flows.removingIDs],
    errors: [...flows.errors],
  }
}

/**
 * Build the deps object, construct `WorktreeFlows`, and register its IPC surface: five channels
 * (`worktrees:create`, `worktrees:quickCreate`, `worktrees:rename`, `worktrees:usedNames`,
 * `worktrees:existing`) plus the push (`worktrees:state`) and its `worktrees:dismissError`.
 *
 * `sessions`, `refreshBranches` and `broadcast` are the three things this module cannot reach on
 * its own — the session manager `ipc.ts` already owns, the branch-cache nudge it already defines,
 * and the one broadcaster every channel in `ipc.ts` shares.
 */
export function registerWorktreeHandlers(
  sessions: SessionManager,
  refreshBranches: () => Promise<void>,
  broadcast: (channel: string, ...args: unknown[]) => void,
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
    remoteBridgeRefusal: composeRemoteBridgeRefusal(remoteBridgeProbe),
    evictSession: (id) => sessions.evictWorkspace(id),
    evictPersistedState: (id) => evictWorktreeState(id),
    seedClaudeInput: (workspace, contents) => sessions.write(sessionKey(workspace.id, 'claude'), contents),
    confirmPermanentDelete: (id) => confirmPermanentDelete(id),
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
    async (_event, parentID: unknown, sourceRaw: unknown, folder: unknown): Promise<string | null> => {
      if (typeof parentID !== 'string' || typeof folder !== 'string') return "Can't create a worktree: invalid request."
      const source = validateNewWorktreeSource(sourceRaw)
      if (source === null) return "Can't create a worktree: invalid request."
      const result = await readWorkspaces()
      if (!result.ok) return CONFIG_UNREADABLE
      const parent = result.workspaces.find((candidate) => candidate.id === parentID)
      if (parent === undefined) return "Can't create a worktree: unknown workspace."
      await flows.createWorktree(source, folder, parent)
      return null
    },
  )

  // The whole ⇧-click quick-create path lives here, behind one channel, not split across the IPC
  // boundary: the generator needs the used-name set, which needs a git call, so the renderer keeps
  // only the sheet-or-not decision and pays no round trip for names it does nothing else with.
  ipcMain.handle('worktrees:quickCreate', async (_event, parentID: unknown): Promise<string | null> => {
    if (typeof parentID !== 'string') return "Can't create a worktree: invalid request."
    const result = await readWorkspaces()
    if (!result.ok) return CONFIG_UNREADABLE
    const parent = result.workspaces.find((candidate) => candidate.id === parentID)
    if (parent === undefined) return "Can't create a worktree: unknown workspace."
    const parentPath = expandTilde(parent.path, home)
    if (await hasDotGit(parentPath)) {
      const used = await usedNamesForRepo(result.workspaces, parent, parentPath)
      await flows.createBlankWorktree(generate(used), parent)
    } else {
      await flows.quickCreatePlainWorktree(parent)
    }
    return null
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

  ipcMain.on('worktrees:dismissError', () => flows.dismissError())

  return flows
}

/**
 * The interactive permanent delete's confirmation — a plain destructive confirmation, following
 * `confirmRemoveWorkspace.ts`'s shape. Its wording is Task 10's; this is enough to unblock the flow.
 */
async function confirmPermanentDelete(id: string): Promise<boolean> {
  const result = await readWorkspaces()
  if (!result.ok) return false
  const worktree = result.workspaces.find((candidate) => candidate.id === id)
  if (worktree === undefined) return false
  const confirmation = await showMessageBoxIn(dialog, BrowserWindow.getAllWindows()[0], {
    type: 'warning',
    message: `Permanently delete “${worktree.name}”?`,
    detail: "This removes its git worktree from disk and can't be undone.",
    buttons: ['Delete', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  return confirmation.response === 0
}
