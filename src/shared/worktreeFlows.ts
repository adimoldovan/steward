/**
 * The worktree mutation flows: creation (blank / prompt / issue / PR / existing / plain), branch
 * rename, the dirty-archive state machine, permanent delete and the purge routing — with the
 * in-flight gates that guard them and the error list they report through.
 *
 * Imports no DOM, no git, no Electron and no `node:` module. Every effect arrives as an injected
 * callback.
 *
 * Two contracts the wiring has to hold:
 *
 * - The `Workspace` values handed in are the **stored** form, with `path` tilde-abbreviated as it is
 *   on disk. `home` expands them, and new children are built with the same abbreviation.
 * - `WorktreeStore.mutate` calls its `apply` **once, synchronously**, against the freshest list. The
 *   Existing-tab flow depends on it (see `openExistingWorktree`), and the plain-worktree flow orders
 *   one effect inside it.
 */
import {
  addWorktree as insertChild,
  archive,
  remove,
  resolveCommand,
  unarchive,
} from './workspaceMutations.ts'
import {
  allWorktreesOf,
  expandTilde,
  forPlainWorktree,
  forWorktree,
  isArchived,
  isGitBackedWorktree,
  resolvedGhCommand,
  worktreesOf,
  type Workspace,
} from './workspace.ts'
import { toReferenceDate } from './configFile.ts'
import { displayName, relativeTo, standardize } from './filePath.ts'
import type { GitWriteOutcome } from './gitNetwork.ts'
import { generate } from './worktreeName.ts'

// MARK: - Sources

/** A worktree that already exists on disk, as the Existing tab lists it (`gitWorktree.ts`). */
export interface ExistingWorktreeChoice {
  readonly path: string
  readonly branch: string | null
}

/** The slice of a GitHub issue, Fizzy card or Steward task this module needs. */
export interface WorktreeIssue {
  /** `issue-gh-<n>` / `card-fz-<n>` / `task-s-<n>` — the branch *and* the folder, so it can already be taken. */
  readonly worktreeName: string
}

/** The slice of a pull request this module needs. */
export interface WorktreePullRequest {
  readonly number: number
  /** `pr-<n>` — the folder only. The checked-out branch is the PR's own head branch. */
  readonly worktreeName: string
  /** `owner/repo` on github.com. Without it, `gh` picks the repository from the clone's remotes. */
  readonly repository?: string
}

/** What the New Worktree sheet hands back. All five cases exist so none can be dropped silently. */
export type NewWorktreeSource =
  | { readonly kind: 'blank'; readonly name: string }
  | { readonly kind: 'prompt'; readonly name: string; readonly contents: string }
  | { readonly kind: 'issue'; readonly issue: WorktreeIssue }
  | { readonly kind: 'pullRequest'; readonly pullRequest: WorktreePullRequest }
  | { readonly kind: 'existing'; readonly worktree: ExistingWorktreeChoice }

// MARK: - Seams

/** The outcome of a store write: `refused` is the mutation declining, `failed` is the config. */
export type StoreOutcome = 'written' | 'refused' | 'failed'

export interface WorktreeStore {
  /**
   * The current list, or `null` when the config can't be read or parsed. Re-checked at action
   * time, not only when the sheet opened, so a config that went unparseable in the meantime is a
   * quiet no-op instead of a spurious "couldn't add".
   */
  read(): Promise<readonly Workspace[] | null>
  /**
   * Read-modify-write as one turn. `apply` is synchronous **by type**: nothing can be awaited
   * between a lookup it makes and the list it returns, which is the whole guarantee
   * `openExistingWorktree` rests on.
   */
  mutate(apply: (list: readonly Workspace[]) => Workspace[] | null): Promise<StoreOutcome>
}

/**
 * The git commands the flows run, injected so no test shells out. Signatures match `gitWorktree.ts`.
 * Every implementation but `removeWorktree` must wrap its call in `gitQueue.run(...)`, or concurrent
 * writes on one repo collide on `.git/index.lock` (`queuedWorktreeGit` says why the remove is not).
 */
export interface WorktreeGit {
  addWorktree(branch: string, worktreePath: string, repo: string, newBranch: boolean): Promise<GitWriteOutcome>
  /** `git worktree add --detach` then `<gh> pr checkout <number>`, rolled back when the checkout fails. */
  addPullRequestWorktree(
    number: number,
    worktreePath: string,
    repo: string,
    gh: string,
    remoteCommand: string | null,
    repository: string | null,
  ): Promise<GitWriteOutcome>
  removeWorktree(worktreePath: string, repo: string, force: boolean): Promise<GitWriteOutcome>
  hasUncommittedChanges(worktreePath: string): Promise<boolean>
  existingBranchNames(repo: string): Promise<ReadonlySet<string>>
  renameBranch(oldName: string, newName: string, repo: string): Promise<GitWriteOutcome>
  currentBranch(worktreePath: string): Promise<string | null>
}

export interface WorktreeFlowDeps {
  readonly store: WorktreeStore
  readonly git: WorktreeGit
  /** The user's home directory, for expanding and re-abbreviating stored paths. */
  readonly home: string
  /** A fresh UUID, for workspace ids and Claude session ids. */
  newID(): string

  /**
   * Whether `path` holds a `.git`. A live stat, never the cached detector: the pre-detection
   * window would let a plain worktree be created inside a real repo's folder.
   */
  hasDotGit(path: string): Promise<boolean>
  /** Create `path` and its intermediate directories. Returns a message on failure, `null` on success. */
  createDirectory(path: string): Promise<string | null>
  /** Whether the directory is still there — the permanent delete's "already gone" fallback. */
  directoryExists(path: string): Promise<boolean>
  /**
   * `realpath`, falling back to its argument. **Synchronous on purpose**: it is called inside the
   * store's `apply`, and an async resolver could only be awaited in the one gap the Existing-tab
   * check exists to close.
   */
  resolvePath(path: string): string
  /** The app-wide worktrees folder, or `null` for the sibling `<repo>-worktrees/` default. */
  worktreesFolder(): Promise<string | null>

  /**
   * Whether a remote parent's worktrees can be created: `null` to proceed, otherwise the refusal
   * to show. Runs once per creation, before the body, and only for a remote parent.
   */
  remoteBridgeRefusal(parentName: string, expandedPath: string, remote: string): Promise<string | null>

  /** Run the worktree's archive command in its folder. Returns a message on failure, `null` on success. */
  runArchiveCommand(worktree: Workspace, command: string): Promise<string | null>
  /** The *full* session teardown, not a stop-only idle: an archived worktree has no row to reach its panes through. */
  evictSession(id: string): void
  /** Delete the Activity log of a git worktree's own folder. Archive only, since a permanent delete always follows one. */
  deleteActivityLog(path: string): Promise<void>
  /** Reclaim the persisted pane layout and open tabs — permanent delete only, never archive. */
  evictPersistedState(id: string): void
  /** Paste the prompt into the worktree's Claude pane, and with `submit` press Enter after it. */
  seedClaudeInput(workspace: Workspace, contents: string, submit: boolean): void
  /** The interactive permanent delete's confirmation, unsaved buffers included. The purge never calls it. */
  confirmPermanentDelete(id: string): Promise<boolean>

  /** One-time seed: never clobbers a live id the SessionStart hook recorded. */
  ensureSpace(id: string, sessionID: string): void
  /** Unconditional seed, for a child that has no conversation yet. */
  seedSpace(id: string, sessionID: string): void
  /** Drop a space's sidecar — the creation rollback and the drop-an-entry route. */
  removeSpace(id: string): void
  /** The conversation `claude --continue` would resume in `cwd` today, or null. */
  mostRecentClaudeSessionID(cwd: string): string | null

  /** Select the row that was created, adopted or reused, so the user drops straight into it. */
  onSelect(id: string): void
  /** Nudge the branch cache after a rename, so the label catches up without waiting for the watcher. */
  onBranchRenamed(): void
}

/**
 * `WorktreeFlows`'s observable state, arrayified for the wire — the wiring's `onChange` push
 * payload. All six fields (four id sets, the error list, and the dirty-archive confirmation) change
 * together, so the renderer takes one push rather than six.
 */
export interface WorktreeFlowsState {
  readonly creatingParentIDs: readonly string[]
  readonly renamingIDs: readonly string[]
  readonly archivingIDs: readonly string[]
  readonly removingIDs: readonly string[]
  readonly errors: readonly string[]
  /** The archived worktree that `errors[0]`'s alert may force delete, or null. */
  readonly errorForceDeleteID: string | null
  /**
   * The dirty worktree whose archive confirmation is up, or null. The confirmation is renderer-side,
   * so the state driving it crosses the wire; the whole `Workspace` rather than its id, because the
   * alert names the worktree and the renderer's own list can lag this push.
   */
  readonly confirmingDirtyArchive: Workspace | null
}

// MARK: - Pure path helpers

/**
 * Resolve the New Worktree sheet's Folder row to a path relative to `parentPath` — `""` for the
 * parent's own folder, `"projects/dashboard"` for one inside it, `null` when it lands outside.
 *
 * The field takes what a person types or a folder panel returns: relative, absolute, `~/…`, with
 * `..` and stray slashes. All of it is resolved to an absolute candidate and handed to `relativeTo`
 * (`filePath.ts`), so containment is decided **once**, by the one rule `isWithin`/`relativeTo` also
 * use elsewhere in this module — rather than by the two callers here, the sheet, which disables
 * Create, and the creation path, which refuses. `parentPath` is already expanded. The equal-paths
 * case answers `""`, not `relativeTo`'s `null`: that's what lets an empty or unchanged Folder row
 * mean "the parent's own folder".
 */
export function subpath(folder: string, parentPath: string, home: string): string | null {
  const trimmed = folder.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith('~') && home === '') return null
  const expanded = expandTilde(trimmed, home)
  const parent = '/' + standardize(parentPath).join('/')
  const candidate = expanded.startsWith('/') ? expanded : `${parent}/${expanded}`
  if (standardize(candidate).join('/') === standardize(parent).join('/')) return ''
  return relativeTo(candidate, parent)
}

/**
 * The worktree container for a repo, where each worktree lives in a `<name>` leaf: `<folder>/<repo>`
 * when the app-wide worktrees folder is set, else the sibling `<repo>-worktrees/`. Shared with the
 * sheet's name suggestions, which stat it.
 *
 * A folder that holds the repo itself — `~/code` for `~/code/steward` — would make `<folder>/<repo>`
 * the repository, and every worktree a subfolder of the main checkout, so it gets the sibling too.
 * Compared without case, as the default macOS volume is. A symlinked spelling of the folder still
 * gets past it.
 */
export function worktreeContainer(repoPath: string, folder: string | null = null): string {
  const normalized = '/' + standardize(repoPath).join('/')
  const cut = normalized.lastIndexOf('/')
  const repo = normalized.slice(cut + 1)
  const sibling = `${normalized.slice(0, cut)}/${repo}-worktrees`
  if (folder === null) return sibling
  const container = `/${standardize(folder).join('/')}/${repo}`
  return container.toLowerCase() === normalized.toLowerCase() ? sibling : container
}

/**
 * The container for `parent`'s worktrees. A remote parent ignores the worktrees folder: its
 * worktrees must resolve inside the VM, and only the bridge path does (see the symlink in docs/implementation-notes.md).
 */
export function containerFor(parent: Workspace, repoPath: string, folder: string | null): string {
  return worktreeContainer(repoPath, resolveCommand(parent.remoteCommand) === null ? folder : null)
}

/**
 * The refusal for a workspace that can host neither kind of worktree: it isn't a git repository, so
 * there is no `git worktree` to add, and it is remote, so a plain one is off too. Shared by the
 * sidebar's pre-flight check and the creation path so both word it the same way.
 */
export function noRepositoryMessage(name: string, expandedPath: string): string {
  return `Can't create a worktree of ${name}: there's no git repository at ${expandedPath}.`
}

// MARK: - The flows

/**
 * The parent as the store holds it now. A flow reads `parent` before a `git worktree add` that can
 * take seconds, so a settings save in that time must still reach the child it copies them into.
 * `path` and `remoteCommand` stay as the flow read them: the folder checks and the VM bridge probe
 * ran against those, and the child must not take a value nothing checked.
 */
function current(fresh: readonly Workspace[], parent: Workspace): Workspace {
  const stored = fresh.find((w) => w.id === parent.id) ?? parent
  return { ...stored, path: parent.path, remoteCommand: parent.remoteCommand }
}

/** Bound on `errorList`: a repeatedly failing purge target must not grow it forever. */
const MAX_ERRORS = 20

export class WorktreeFlows {
  /** The tail of each parent's creation queue, keyed by **parent** id: there is no child id yet. A
   *  flow checks for an existing name or branch and then acts on it across several awaits, so a
   *  second creation running beside it could pass the same check. It waits for the first instead. */
  private readonly creationQueues = new Map<string, Promise<void>>()
  private readonly renaming = new Set<string>()
  /** Held while the "is it dirty?" check runs, *before* the archive itself, so the row spins for it. */
  private readonly archiving = new Set<string>()
  private readonly removing = new Set<string>()

  /** A list, not a single value: two operations failing close together must not overwrite each other. */
  private readonly errorList: { message: string; forceDeleteID: string | null }[] = []

  private confirming: Workspace | null = null
  private readonly queuedDirtyArchives: Workspace[] = []

  private readonly listeners = new Set<() => void>()

  constructor(private readonly deps: WorktreeFlowDeps) {}

  // MARK: Observable state

  get creatingParentIDs(): ReadonlySet<string> {
    return new Set(this.creationQueues.keys())
  }

  get renamingIDs(): ReadonlySet<string> {
    return this.renaming
  }

  get archivingIDs(): ReadonlySet<string> {
    return this.archiving
  }

  get removingIDs(): ReadonlySet<string> {
    return this.removing
  }

  get errors(): readonly string[] {
    return this.errorList.map((error) => error.message)
  }

  get errorForceDeleteID(): string | null {
    return this.errorList[0]?.forceDeleteID ?? null
  }

  /**
   * Drop the error that offered a force delete of `id`, and say whether there was one. Main
   * forces a delete only when this is true, so the renderer cannot force one that no alert offered.
   */
  takeForceDeleteOffer(id: string): boolean {
    const index = this.errorList.findIndex((error) => error.forceDeleteID === id)
    if (index === -1) return false
    this.errorList.splice(index, 1)
    this.notify()
    return true
  }

  /** The dirty worktree whose archive confirmation is up, or null when none is. */
  get confirmingDirtyArchive(): Workspace | null {
    return this.confirming
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Drop the oldest message — the one an alert would be showing. */
  dismissError(): void {
    if (this.errorList.length === 0) return
    this.errorList.shift()
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private report(message: string, forceDeleteID: string | null = null): void {
    this.errorList.push({ message, forceDeleteID })
    if (this.errorList.length > MAX_ERRORS) this.errorList.shift()
    this.notify()
  }

  private expanded(workspace: Workspace): string {
    return expandTilde(workspace.path, this.deps.home)
  }

  // MARK: Creation

  /**
   * Dispatch a source chosen in the sheet to its creation handler. A **non-git** parent takes every
   * source and turns it into a named plain worktree instead — decided by a live `.git` stat, never a
   * cached detector, so the pre-detection window cannot fool it into creating a plain worktree
   * inside a real repo's folder.
   *
   * `folder` is the sheet's Folder row: a path inside a non-git parent to root the plain worktree
   * at. It means nothing for a repo, whose worktrees go in `worktreeContainer`'s folder.
   *
   * `background` leaves the selection where it is: the worktree is added, or found, but not opened.
   *
   * `onCreated` hears about an issue or pull request worktree this call made, and not about one it
   * found already there.
   */
  async createWorktree(
    source: NewWorktreeSource,
    folder: string,
    parent: Workspace,
    background = false,
    onCreated?: (child: Workspace) => void,
  ): Promise<void> {
    if (!(await this.deps.hasDotGit(this.expanded(parent)))) {
      await this.createPlainWorktree(source, folder, parent, background, onCreated)
      return
    }
    switch (source.kind) {
      case 'blank':
        await this.createBlankWorktree(source.name, parent, background)
        return
      case 'prompt':
        await this.openPromptInWorktree(source.name, source.contents, parent, background)
        return
      case 'issue':
        await this.openIssueInWorktree(source.issue, parent, background, onCreated)
        return
      case 'pullRequest':
        await this.openPullRequestInWorktree(source.pullRequest, parent, background, onCreated)
        return
      case 'existing':
        await this.openExistingWorktree(source.worktree, parent, background)
        return
      default: {
        // Exhaustive by type: a sixth source cannot be added without a handler.
        const unhandled: never = source
        return unhandled
      }
    }
  }

  /**
   * Every source a non-git workspace can offer becomes a named plain worktree. There is no branch to
   * make, so blank and prompt use the typed name and an issue uses its `worktreeName`; the prompt is
   * sent to the pane exactly as the git path does. When the name resolves to a worktree that already
   * exists, the prompt is pasted there but not submitted: its pane may hold a conversation under
   * way, and pasting beats dropping what the user typed.
   */
  private async createPlainWorktree(
    source: NewWorktreeSource,
    folder: string,
    parent: Workspace,
    background: boolean,
    onCreated?: (child: Workspace) => void,
  ): Promise<void> {
    let name: string
    switch (source.kind) {
      case 'blank':
      case 'prompt':
        name = source.name
        break
      case 'issue':
        name = source.issue.worktreeName
        break
      case 'pullRequest':
      case 'existing':
        // The sheet omits the PR and Existing tabs for a non-git workspace, so this is only
        // reachable if the repo stopped being one while the sheet was open. Say so rather than
        // dropping the click.
        this.report(noRepositoryMessage(parent.name, this.expanded(parent)))
        return
      default: {
        const unhandled: never = source
        return unhandled
      }
    }
    let created = false
    const child = await this.addPlainWorktree(name, folder, parent, background, (made) => {
      created = true
      if (source.kind === 'issue') onCreated?.(made)
    })
    if (child !== null && source.kind === 'prompt') this.deps.seedClaudeInput(child, source.contents, created)
  }

  /** The sheet's Blank tab, and the ⇧-click quick path with a generated name. A generated name is
   *  picked inside the queue, after the creations ahead of it have taken theirs. */
  async createBlankWorktree(
    name: string | ((parent: Workspace) => Promise<string>),
    parent: Workspace,
    background = false,
  ): Promise<void> {
    await this.runWorktreeCreation(parent, async (parent) => {
      await this.addGitWorktree(typeof name === 'string' ? name : await name(parent), parent, true, background)
    })
  }

  /**
   * The sheet's Prompt tab: create the worktree, then send the prompt to its Claude pane. That seed
   * is the sole delivery; no file is written into the worktree.
   */
  async openPromptInWorktree(
    name: string,
    contents: string,
    parent: Workspace,
    background = false,
  ): Promise<void> {
    await this.runWorktreeCreation(parent, async (parent) => {
      const child = await this.addGitWorktree(name, parent, true, background)
      if (child !== null) this.deps.seedClaudeInput(child, contents, true)
    })
  }

  /**
   * A worktree named after an issue. The name is fixed, unlike the random "+", so it can already be
   * taken. In order: an existing worktree child for it is selected; an existing *branch* with no
   * worktree is attached (`git worktree add`, no `-b`) — a prior worktree removed but its branch
   * left behind, or a branch made outside the app; otherwise a fresh branch and worktree.
   */
  async openIssueInWorktree(
    issue: WorktreeIssue,
    parent: Workspace,
    background = false,
    onCreated?: (child: Workspace) => void,
  ): Promise<void> {
    const name = issue.worktreeName
    if (await this.selectExistingWorktree(name, parent, background)) return

    await this.runWorktreeCreation(parent, async (parent) => {
      if (await this.selectExistingWorktree(name, parent, background)) return
      const branchExists = (await this.deps.git.existingBranchNames(this.expanded(parent))).has(name)
      const child = await this.addGitWorktree(name, parent, !branchExists, background)
      if (child !== null) onCreated?.(child)
    })
  }

  /**
   * A worktree that checks out a PR. The folder is `pr-<number>`; the checked-out branch is the PR's
   * own head branch, so there is no attach path — `gh pr checkout` reuses a branch that already
   * exists locally. An existing child for this PR is selected instead.
   *
   * The checkout runs with the parent's resolved `gh` command and remote prefix, both read from the
   * stored workspace — never from the renderer.
   */
  async openPullRequestInWorktree(
    pullRequest: WorktreePullRequest,
    parent: Workspace,
    background = false,
    onCreated?: (child: Workspace) => void,
  ): Promise<void> {
    const name = pullRequest.worktreeName
    // Selected, not flagged: only a worktree this call creates is known to have a PR. One that
    // already exists may have lost it — branch renamed, PR closed — and the flag has no expiry.
    if (await this.selectExistingWorktree(name, parent, background)) return

    await this.runWorktreeCreation(parent, async (parent) => {
      if (await this.selectExistingWorktree(name, parent, background)) return
      const repo = this.expanded(parent)
      const worktreePath = `${containerFor(parent, repo, await this.deps.worktreesFolder())}/${name}`
      const result = await this.deps.git.addPullRequestWorktree(
        pullRequest.number,
        worktreePath,
        repo,
        resolvedGhCommand(parent),
        resolveCommand(parent.remoteCommand),
        pullRequest.repository ?? null,
      )
      const child = await this.insertWorktree(result, name, parent, worktreePath, background)
      if (child !== null) onCreated?.(child)
    })
  }

  /**
   * Select the parent's worktree named `name`, if there is one, and say whether there was — true
   * also when the config is unreadable, since nothing can be created then either. Checked once
   * before queueing, so an existing one opens at once, and again inside the queue, because the
   * creation queued ahead may be the one that made it.
   */
  private async selectExistingWorktree(name: string, parent: Workspace, background: boolean): Promise<boolean> {
    const list = await this.deps.store.read()
    if (list === null) return true
    const existing = worktreesOf(list, parent.id).find((child) => child.name === name)
    if (existing === undefined) return false
    if (!background) this.deps.onSelect(existing.id)
    return true
  }

  /**
   * Adopt a worktree that already exists on disk (the sheet's Existing tab). Nothing is created,
   * but it runs in the same queue for the remote bridge check: a VM missing the symlink leaves
   * an adopted worktree just as dead in its panes as a freshly created one.
   *
   * Two staleness checks, since the sheet can sit open for minutes over a list that was true when
   * it loaded:
   *
   * 1. A row already on that directory is **selected, not duplicated** — unarchived if it was
   *    archived, refused with a message if it belongs to some other parent. The lookup covers
   *    **every** row, not just this parent's children (a second window may have added one since the
   *    tab loaded), and compares symlink-resolved paths.
   * 2. The directory is re-checked for a `.git`, not merely for a folder. Every other flow *makes*
   *    what it adds; this one takes it on trust, and a `git worktree remove` run in a terminal
   *    meanwhile would otherwise leave a row whose every pane is rooted at nothing.
   *
   * Check 1 is more than check-then-act only because nothing between the lookup and the write
   * awaits; the creation queue cannot stand in for it, since it is per parent and cannot stop
   * another parent, or a write outside this flow, from claiming the same directory. The lookup and the insert therefore live inside `mutate`'s synchronous
   * `apply`, the `.git` stat is hoisted above it, and the path resolver is synchronous. Put an
   * `await` back in that gap and two windows get the same directory and two rows on it — two
   * Claude panes cross-loading one cwd, and either row's purge `git worktree remove --force`-ing
   * the other's folder.
   *
   * Resolves `true` only when this call added the row.
   */
  async openExistingWorktree(
    worktree: ExistingWorktreeChoice,
    parent: Workspace,
    background = false,
    quiet = false,
  ): Promise<boolean> {
    const list = await this.deps.store.read()
    if (list === null) return false
    let added = false
    await this.runWorktreeCreation(parent, async (parent) => {
      const looksLikeWorktree = await this.deps.hasDotGit(worktree.path)
      const name = displayName(worktree.path)
      const decision: { error: string | null; selected: string | null; child: Workspace | null } = {
        error: null,
        selected: null,
        child: null,
      }

      const outcome = await this.deps.store.mutate((fresh) => {
        const target = this.deps.resolvePath(worktree.path)
        const existing = fresh.find(
          (candidate) => this.deps.resolvePath(this.expanded(candidate)) === target,
        )
        if (existing !== undefined) {
          if (existing.parentID !== parent.id) {
            decision.error =
              existing.archivedAt !== null
                ? `${worktree.path} already has a row, “${existing.name}”, in the archive — ` +
                  'unarchive it there rather than adding it again.'
                : `${worktree.path} is already open as “${existing.name}”, outside ` +
                  `${parent.name} — so there's nothing to add here.`
            return null
          }
          decision.selected = existing.id
          // `null` when it was never archived: nothing to write, and the row is selected either way.
          return unarchive(fresh, existing.id)
        }
        if (!looksLikeWorktree) {
          decision.error =
            `There's no worktree at ${worktree.path} any more — it was removed while the New ` +
            'Worktree sheet was open.'
          return null
        }
        const child = forWorktree(this.deps.newID(), name, worktree.path, this.deps.home, current(fresh, parent))
        decision.child = child
        return insertChild(fresh, child)
      })

      if (decision.error !== null) {
        if (!quiet) this.report(decision.error)
        return
      }
      if (decision.selected !== null) {
        if (!background) this.deps.onSelect(decision.selected)
        return
      }
      const child: Workspace | null = decision.child
      if (child === null) return
      if (outcome !== 'written') {
        if (quiet) return
        this.report(
          `Couldn't add the worktree at ${worktree.path} to the sidebar (the workspace list changed).`,
        )
        return
      }
      added = true
      if (!background) this.deps.onSelect(child.id)
    })
    return added
  }

  /**
   * Quick-create a plain worktree of a non-git workspace — the ⇧-click "+". Nothing is touched on
   * disk, so a distinct sidebar label is the only collision to avoid; archived children count, so
   * a fresh label cannot collide with one that reappears when it is unarchived.
   */
  async quickCreatePlainWorktree(parent: Workspace): Promise<void> {
    const list = await this.deps.store.read()
    if (list === null) return
    const used = new Set(allWorktreesOf(list, parent.id).map((child) => child.name))
    await this.addPlainWorktree(generate(used), '', parent)
  }

  /**
   * Add a plain worktree and select it, returning the worktree to work in — or null when there is
   * none to give. There is no branch or `git worktree` to make: it is a second, independent
   * terminal/files/browser session sharing the parent's folder, so it never goes through the
   * creation queue — nothing to await, so no spinner.
   *
   * **The ordering below is the design.** Each step names what breaks when it moves.
   */
  private async addPlainWorktree(
    name: string,
    folder: string,
    parent: Workspace,
    background = false,
    onCreated?: (child: Workspace) => void,
  ): Promise<Workspace | null> {
    // Guards, in order: the config is mutable, the parent is top-level, the parent is not a git
    // repo (a live stat, not a cached detector), the parent is not remote.
    const list = await this.deps.store.read()
    if (list === null) return null
    if (parent.parentID !== null) return null
    const parentPath = this.expanded(parent)
    if (await this.deps.hasDotGit(parentPath)) return null
    const remote = resolveCommand(parent.remoteCommand)
    if (remote !== null) {
      // A plain worktree's whole isolation rests on Claude session pinning, and a remote pane's
      // command starts with the prefix rather than `claude`, so the command resolver returns it
      // verbatim and the two panes sharing the folder would cross-load each other's conversation.
      // Reported, not silent: the only way here is a repo that stopped being one, and a click that
      // does nothing reads as a bug.
      this.report(noRepositoryMessage(parent.name, parentPath))
      return null
    }

    // The Folder row's path, resolved against the parent and refused if it escapes: a child rooted
    // outside its parent is a top-level workspace wearing a worktree's row.
    const relative = subpath(folder, parentPath, this.deps.home)
    if (relative === null) {
      this.report(`Can't create a worktree at ${folder}: it's outside ${parentPath}.`)
      return null
    }
    // A folder that isn't there yet is created — "a new project" is the whole point of the row.
    const childPath = relative === '' ? parentPath : `${parentPath}/${relative}`
    const createError = await this.deps.createDirectory(childPath)
    if (createError !== null) {
      this.report(`Couldn't create ${childPath}: ${createError}`)
      return null
    }

    // 1. Register the parent as a Claude space before it starts sharing its cwd: once plain children
    //    live in the same folder, the parent's default `--continue` would resume whichever of them
    //    ran most recently instead of the parent's own chat. Adopt the parent's *current* most-recent
    //    conversation so its pane keeps resuming that exact session. `ensureSpace` is one-time and
    //    will not clobber a live id the SessionStart hook recorded.
    //    **Ahead of the name-reuse branch below**: the parent shares its folder from the moment a
    //    child exists at all, including one a hand-written config declared — move this after the
    //    reuse return and a parent that already has a child never gets its own conversation pinned.
    //    Only when the child actually shares the folder: one rooted at a sub-folder has a cwd of its
    //    own, where `--continue` still resolves the parent's own conversation.
    if (relative === '') {
      this.deps.ensureSpace(
        parent.id,
        this.deps.mostRecentClaudeSessionID(parentPath) ?? this.deps.newID(),
      )
    }

    const decision: { reused: Workspace | null; child: Workspace | null } = { reused: null, child: null }
    const outcome = await this.deps.store.mutate((fresh) => {
      // 2. A child already holding the name is reused rather than duplicated — what makes re-picking
      //    the same issue land on the worktree it already has. **Archived children count**: nothing
      //    on disk stops a second row taking the name, and an archived match has no row to select, so
      //    it is unarchived instead of colliding the moment it comes back.
      const existing = allWorktreesOf(fresh, parent.id).find((child) => child.name === name)
      if (existing !== undefined) {
        decision.reused = existing
        return unarchive(fresh, existing.id)
      }
      const child = forPlainWorktree(this.deps.newID(), name, current(fresh, parent), relative)
      // 3. Seed the child's own space with a fresh session **before the add**, so its pane launches
      //    isolated from the first spawn rather than racing `ensureSpace` in the session provider.
      //    The store's `apply` runs synchronously, once, immediately before the write.
      this.deps.seedSpace(child.id, this.deps.newID())
      decision.child = child
      return insertChild(fresh, child)
    })

    const reused: Workspace | null = decision.reused
    if (reused !== null) {
      if (!background) this.deps.onSelect(reused.id)
      return reused
    }
    const child: Workspace | null = decision.child
    if (child === null) return null
    if (outcome !== 'written') {
      // 4. The add lost a race, so don't strand the sidecar seeded for a child that never existed.
      this.deps.removeSpace(child.id)
      return null
    }
    if (!background) this.deps.onSelect(child.id)
    onCreated?.(child)
    return child
  }

  /**
   * Run a creation `body` after every creation already queued for this parent, and hold the
   * parent's spinner until the queue is empty. Each creation waits for the one before it, so a
   * second issue or PR opened while the first is still checking out runs next instead of racing it.
   *
   * For a **remote** parent the VM's bridge symlink is checked first — here rather than in each
   * creation flow, since they all pass through this. A worktree created without it looks fine on the
   * Mac and is broken inside the VM, so the creation is refused with the fix instead.
   *
   * The queue is joined before the first `await` here, so creations run in the order they reach it.
   * Every public flow awaits something first, such as a `.git` stat or a store read, so that is not
   * always the order of the clicks.
   */
  private async runWorktreeCreation(parent: Workspace, body: (parent: Workspace) => Promise<void>): Promise<void> {
    const previous = this.creationQueues.get(parent.id)
    // A failed creation must not stop the ones queued behind it; its own caller still sees the error.
    const run = (previous ?? Promise.resolve()).catch(() => undefined).then(() => this.createUnderBridgeCheck(parent, body))
    this.creationQueues.set(parent.id, run)
    if (previous === undefined) this.notify()
    try {
      await run
    } finally {
      if (this.creationQueues.get(parent.id) === run) {
        this.creationQueues.delete(parent.id)
        this.notify()
      }
    }
  }

  /** A queued creation can wait for minutes behind slow checkouts, so its parent is looked up
   *  again and `body` gets that copy: one removed meanwhile would only leave a folder no row points
   *  at, and one given a remote command meanwhile must not run `gh` on the Mac. */
  private async createUnderBridgeCheck(
    queued: Workspace,
    body: (parent: Workspace) => Promise<void>,
  ): Promise<void> {
    const list = await this.deps.store.read()
    if (list === null) return
    const parent = list.find((candidate) => candidate.id === queued.id)
    if (parent === undefined) return
    const remote = resolveCommand(parent.remoteCommand)
    if (remote !== null) {
      const refusal = await this.deps.remoteBridgeRefusal(parent.name, this.expanded(parent), remote)
      if (refusal !== null) {
        this.report(refusal)
        return
      }
    }
    await body(parent)
  }

  /**
   * `git worktree add` — creating branch `name` when `newBranch`, else attaching the already-existing
   * branch of that name — at `<container>/<name>`, then the shared tail. Callers run it inside `runWorktreeCreation`.
   */
  private async addGitWorktree(
    name: string,
    parent: Workspace,
    newBranch: boolean,
    background = false,
  ): Promise<Workspace | null> {
    const repo = this.expanded(parent)
    const worktreePath = `${containerFor(parent, repo, await this.deps.worktreesFolder())}/${name}`
    const result = await this.deps.git.addWorktree(name, worktreePath, repo, newBranch)
    return this.insertWorktree(result, name, parent, worktreePath, background)
  }

  /**
   * The shared creation tail: on success insert the nested workspace — with every setting copied from
   * the parent — and select it unless `background`. On a git failure the message goes to the error list.
   * If the worktree lands on disk but the list changed so it cannot be added, the user is told
   * **where it is and how to remove it** rather than being left with a directory the app silently
   * orphaned.
   */
  private async insertWorktree(
    result: GitWriteOutcome,
    name: string,
    parent: Workspace,
    worktreePath: string,
    background = false,
  ): Promise<Workspace | null> {
    if (!result.ok) {
      this.report(result.message)
      return null
    }
    const decision: { child: Workspace | null } = { child: null }
    const outcome = await this.deps.store.mutate((fresh) => {
      decision.child = forWorktree(this.deps.newID(), name, worktreePath, this.deps.home, current(fresh, parent))
      return insertChild(fresh, decision.child)
    })
    const child: Workspace | null = decision.child
    if (outcome !== 'written' || child === null) {
      this.report(
        `Created the worktree at ${worktreePath}, but couldn't add it to the sidebar ` +
          `(the workspace list changed). Remove it with:\ngit worktree remove ${worktreePath}`,
      )
      return null
    }
    if (!background) this.deps.onSelect(child.id)
    return child
  }

  // MARK: Rename

  /**
   * Rename a worktree's branch via `git branch -m` in the parent repo. **The directory is untouched
   * — only the ref moves**, so the live terminals and browsers rooted at the path keep working.
   *
   * The old name is read **live from the worktree**, never from the branch cache: the cache lags
   * git, so trusting it feeds a stale name to `git branch -m <stale> …` and fails spuriously — a
   * second rename fired before the first refresh landed is the real case. A null read (gone detached
   * meanwhile) gets a clear message. On success the branch cache is nudged, so the label catches up
   * without waiting for the `.git` watcher.
   */
  async renameBranch(worktree: Workspace, newName: string): Promise<void> {
    if (this.renaming.has(worktree.id)) return
    const parentID = worktree.parentID
    if (parentID === null) return
    // Taken before the first `await`, so two clicks in one turn collapse to one rename.
    this.renaming.add(worktree.id)
    this.notify()
    try {
      const list = await this.deps.store.read()
      const parent = list?.find((candidate) => candidate.id === parentID)
      if (parent === undefined) return
      const worktreePath = this.expanded(worktree)
      const oldName = await this.deps.git.currentBranch(worktreePath)
      if (oldName === null) {
        this.report(
          `Couldn't rename the branch: the worktree at ${worktreePath} has no ` +
            'checked-out branch (detached HEAD).',
        )
        return
      }
      const result = await this.deps.git.renameBranch(oldName, newName, this.expanded(parent))
      if (result.ok) this.deps.onBranchRenamed()
      else this.report(result.message)
    } finally {
      this.renaming.delete(worktree.id)
      this.notify()
    }
  }

  // MARK: Archive

  /**
   * Archive a worktree: a soft, app-only, recoverable move to the archive — nothing leaves disk. A
   * dirty worktree defers to a confirmation, because archiving starts the retention clock that
   * eventually **force-discards** that work.
   *
   * A **plain** worktree has no git worktree on disk to `git status` — running one would stat the
   * parent's shared folder — so it skips the dirty check.
   */
  async archiveWorktree(worktree: Workspace): Promise<void> {
    if (this.archiving.has(worktree.id)) return
    this.archiving.add(worktree.id)
    this.notify()
    try {
      if (!isGitBackedWorktree(worktree) || !(await this.deps.git.hasUncommittedChanges(this.expanded(worktree)))) {
        await this.writeArchive(worktree)
        return
      }
      // A second click for a worktree already shown or queued is ignored: the row stays visible
      // while its prompt waits behind another's, and stacking a duplicate prompt for one worktree
      // would ask the same question twice.
      if (this.confirming?.id === worktree.id) return
      if (this.queuedDirtyArchives.some((queued) => queued.id === worktree.id)) return
      this.queuedDirtyArchives.push(worktree)
      this.presentNextDirtyArchiveIfIdle()
    } finally {
      this.archiving.delete(worktree.id)
      this.notify()
    }
  }

  /** The dirty-archive confirmation's Archive button: the same archive, past the dirty check. */
  async commitArchive(worktree: Workspace): Promise<void> {
    if (this.archiving.has(worktree.id)) return
    this.archiving.add(worktree.id)
    this.notify()
    try {
      await this.writeArchive(worktree)
    } finally {
      this.archiving.delete(worktree.id)
      this.notify()
    }
  }

  /**
   * Run the archive command, then stamp the entry archived and evict the terminal session — the
   * full teardown, not a stop-only idle, since an archived worktree has no row left to reach its
   * `claude`/shell processes through. Callers hold the `archiving` gate, which keeps the row
   * spinning while the command runs.
   *
   * The eviction follows the write rather than accompanying it: tearing down a session for an
   * archive that never happened — an unparseable config — would cost the scrollback of a worktree
   * still sitting in the sidebar.
   */
  private async writeArchive(stale: Workspace): Promise<void> {
    // The caller's copy was read before it took the gate: an archive that landed since must not
    // run the command a second time.
    const worktree = (await this.deps.store.read())?.find((candidate) => candidate.id === stale.id)
    if (worktree === undefined || isArchived(worktree)) return
    const command = resolveCommand(worktree.archiveCommand ?? null)
    // A failure does not stop the archive: a broken stop command must not keep a finished worktree
    // in the sidebar.
    const failure = command === null ? null : await this.deps.runArchiveCommand(worktree, command)
    const at = toReferenceDate(Date.now())
    const outcome = await this.deps.store.mutate((list) => archive(list, worktree.id, at))
    if (failure !== null) this.report(failure)
    if (outcome !== 'written') return
    this.deps.evictSession(worktree.id)
    // A plain worktree's folder, and so its log, is shared with its parent or a sibling.
    if (isGitBackedWorktree(worktree)) void this.deps.deleteActivityLog(this.expanded(worktree))
  }

  private presentNextDirtyArchiveIfIdle(): void {
    if (this.confirming !== null) return
    const next = this.queuedDirtyArchives.shift()
    if (next === undefined) return
    this.confirming = next
    this.notify()
  }

  /**
   * Dismiss the current dirty-archive confirmation and present the next queued one. Idempotent, so
   * both the button action and the dismissal may call it.
   */
  advanceDirtyArchiveQueue(): void {
    this.confirming = null
    this.presentNextDirtyArchiveIfIdle()
    this.notify()
  }

  // MARK: Permanent delete and purge

  /**
   * Permanently delete an archived worktree: `git worktree remove` in the parent repo, then reclaim
   * its persisted state and drop the entry. `force` is true for the purge (a dirty worktree past
   * retention) and for the error alert's Force Delete, and is never prompted. `suppressError` keeps a deterministically failing purge
   * target from alerting on every foreground.
   *
   * The confirmation comes before any eviction: an evicted, unsaved editor buffer leaves the file
   * unchanged on disk, so a non-force `git worktree remove` would *succeed* rather than refusing —
   * confirming after evicting would be asking "are you sure?" after the damage.
   */
  async permanentlyDeleteWorktree(worktree: Workspace, force: boolean, suppressError = false): Promise<void> {
    if (this.removing.has(worktree.id)) return
    // Taken **before** the confirmation: the dialog is asynchronous, so a second click would
    // otherwise open a second prompt for the same worktree. It costs the plain and orphan routes
    // a spinner they don't need.
    this.removing.add(worktree.id)
    this.notify()
    try {
      if (!force && !(await this.deps.confirmPermanentDelete(worktree.id))) return

      // A plain worktree shares its parent's folder, so there is no git worktree to remove — running
      // `git worktree remove` would target the *parent's* path and fail. Reclaim its state and drop
      // the entry; the shared folder is the parent's and is never touched.
      if (!isGitBackedWorktree(worktree)) {
        await this.dropArchivedEntry(worktree)
        return
      }
      // No resolvable parent repo to run `git worktree remove` in — only reachable through a
      // hand-edited orphan. Drop the app entry, or Delete would silently do nothing and the purge
      // would retry it every foreground forever.
      const list = await this.deps.store.read()
      const parent = list?.find((candidate) => candidate.id === worktree.parentID)
      if (parent === undefined) {
        await this.dropArchivedEntry(worktree)
        return
      }

      const worktreePath = this.expanded(worktree)
      const result = await this.deps.git.removeWorktree(worktreePath, this.expanded(parent), force)
      if (result.ok) {
        await this.dropArchivedEntry(worktree)
        return
      }
      // If the directory is already gone (removed outside the app), git errors but there is nothing
      // left to remove — drop the entry anyway, so a stale archive can't wedge the purge forever.
      if (!(await this.deps.directoryExists(worktreePath))) {
        await this.dropArchivedEntry(worktree)
        return
      }
      // Git says "use --force" when it refuses a worktree with changes in it. Match the phrase, not
      // the flag, because other refusals quote a path, which can hold `--force`.
      if (!suppressError) this.report(result.message, !force && /\buse --force\b/.test(result.message) ? worktree.id : null)
    } finally {
      this.removing.delete(worktree.id)
      this.notify()
    }
  }

  /**
   * Reclaim an archived worktree's state and drop its entry — the shared tail of a successful
   * permanent delete and of the "already gone from disk" cleanup. The sidecar removal is a no-op for
   * a git-backed worktree, which has none; the shared transcript store is never touched.
   *
   * The store write leads: a sidecar dropped for an entry that then failed
   * to leave the config would bring the worktree back on a fresh conversation.
   */
  private async dropArchivedEntry(worktree: Workspace): Promise<void> {
    const outcome = await this.deps.store.mutate((list) => remove(list, new Set([worktree.id])))
    // 'refused': another window already dropped this entry and reclaimed as part of its own write —
    // nothing left to do here.
    if (outcome === 'refused') return
    if (outcome === 'failed') {
      this.report(
        `${worktree.name} was deleted, but its row couldn't be dropped from the sidebar ` +
          '(the workspace list changed) — it stays in the archive; try again.',
      )
      return
    }
    this.deps.evictPersistedState(worktree.id)
    this.deps.removeSpace(worktree.id)
  }

  /**
   * Permanently delete every archived worktree past its retention. The caller owns the retention
   * rule and the triggers (on appear and on every return to the foreground — the app can stay open
   * for days, so a launch-only check misses windows that cross the boundary while it runs); this
   * owns the routing: forced, errors suppressed, and each still through the in-flight gate above so
   * an already-running delete isn't duplicated.
   */
  async purgeExpiredArchives(expiredIDs: readonly string[]): Promise<void> {
    const list = await this.deps.store.read()
    if (list === null) return
    for (const id of expiredIDs) {
      const worktree = list.find((candidate) => candidate.id === id)
      if (worktree === undefined) continue
      await this.permanentlyDeleteWorktree(worktree, true, true)
    }
  }
}
