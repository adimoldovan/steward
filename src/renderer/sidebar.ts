import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import type { GitRepoIDStore } from './gitRepoIDs.ts'
import { issuesSourceFor, type IssueRowActions } from './issuesPane.ts'
import { openNamePrompt } from './namePrompt.ts'
import { openNewWorktreeSheet } from './newWorktreeSheet.ts'
import { isOverlayOpen, onDocumentEscape, registerOverlay } from './overlay.ts'
import { openRenameBranchSheet } from './renameBranchSheet.ts'
import { openSettingsPrompt } from './settingsPrompt.ts'
import {
  groupMenuEntries,
  workspaceMenuEntries,
  workStatusMenuEntries,
  worktreeMenuEntries,
  type ParkState,
  type RowMenuActions,
} from './sidebarMenus.ts'
import { groupHeaderRow, onHoldHeaderRow, workspaceRow, worktreeRow } from './sidebarRows.ts'
import { WorktreeHoverSheets, type WorktreeHoverRead } from './worktreeHoverSheet.ts'
import { alertElement, type AlertSpec } from './viewerAlerts.ts'
import { disposeRows, reconcileRows, type RowEntry } from './rowReconcile.ts'
import { branchStore } from './worktreeBranches.ts'
import { ciPollStore, pullRequestStore, viewerLoginStore } from './pullRequestMaps.ts'
import { DEFAULT_CLAUDE_COMMAND } from '../shared/claudeCommand.ts'
import { insertionIndex, resolveDrop } from '../shared/sidebarDrop.ts'
import { buildSidebarItems, ROW_STATES, selectableRowIDs, type RowState, type SidebarItem } from '../shared/sidebarItems.ts'
import { names, togglingCollapse } from '../shared/grouping.ts'
import { nextSuggestedWorktreeName, showsIssueTab } from '../shared/newWorktreeSheet.ts'
import { neighbor, type Direction } from '../shared/navigation.ts'
import type { TerminalState } from '../shared/session.ts'
import { nameStyle } from '../shared/status.ts'
import { EMPTY_BRANCH_MAP, type BranchMap } from '../shared/worktreeBranches.ts'
import type { AutoPullStatusMap } from '../shared/autoPull.ts'
import {
  pullRequestApproval,
  reviewersOf,
  type WorktreeCIPoll,
  shownPullRequest,
  viewerLoginFor,
  type PullRequestApproval,
  type WorktreeCIStatus,
} from '../shared/worktreeCIStatus.ts'
import { pullRequestMarkdownLink, type WorktreePullRequest } from '../shared/worktreePullRequest.ts'
import {
  autoPullsOnActivate,
  commandList,
  expandTilde,
  isArchived,
  normalizedGroup,
  resolvedIssueSource,
  resolvedPullRequestsFilter,
  rootWorkspaces,
  showsIssues,
  worktreesOf,
  type WorkStatus,
  type Workspace,
} from '../shared/workspace.ts'
import type { Mutation } from '../shared/workspaceMutate.ts'
import { CONFIG_ERROR_HINT } from '../shared/configFile.ts'

/** The sheet builds its own rows from an issue source; the pane's row actions are never reached. */
const NO_ROW_ACTIONS: IssueRowActions = { openURL: () => {}, copy: () => {}, openInWorktree: () => {}, implementInWorktree: () => {} }

/** Trim, blank→null — the settings prompt's own resolve, ahead of `setWorkspaceSettings`'s
 * identical one. */
function resolvedField(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

const ROW_STATE_LABEL: Record<RowState, string> = { active: 'Active', idle: 'Idle', parked: 'Parked' }

const EMPTY_SET: ReadonlySet<string> = new Set()

/** A type of our own, the twin of `FILE_DRAG_TYPE`: `dragID` alone does not say that the drag over the
 * list is a row's, because a row replaced mid-drag never sends the list its `dragend`. */
export const ROW_DRAG_TYPE = 'application/x-steward-sidebar-row'

function isForeignDrag(event: Event): boolean {
  const transfer = (event as DragEvent).dataTransfer
  return transfer ? !transfer.types.includes(ROW_DRAG_TYPE) : false
}

/**
 * The dirty-archive confirmation's body, a verbatim port of `WorkspaceListView.swift:969-974` apart
 * from the name. The second paragraph is not decoration: archiving is the one action that silently
 * throws away a pane's terminal history, and the first paragraph has just promised that everything
 * else survives.
 */
function dirtyArchiveMessage(name: string): string {
  return (
    `"${name}" has uncommitted changes. It stays on disk while archived, but archived worktrees are ` +
    'permanently deleted after 1 week — discarding those changes. Commit first if you want to keep them.' +
    '\n\n' +
    'Archiving also discards its terminal history. The pane layout, open files, and the Claude ' +
    'conversation come back on unarchive.'
  )
}


export class SidebarView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private readonly filterButton: HTMLButtonElement
  /** Mounted only while the filter is on and has hidden every row. */
  private filterEmptyEl: HTMLElement | null = null
  private bannerEl: HTMLElement | null = null
  private workspaces: Workspace[] = []
  private gitRepoIDs: ReadonlySet<string> = EMPTY_SET
  /** `id -> avatar URL` for the row logos. A workspace missing here shows its initial instead. */
  private logos: Record<string, string> = {}
  /** Owned outright, unlike `gitRepoIDs`: nothing else in the renderer reads a worktree's branch yet. */
  private readonly branchStore = branchStore()
  private branches: BranchMap = EMPTY_BRANCH_MAP
  private readonly pullRequests = pullRequestStore()
  private readonly ciPolls = ciPollStore()
  /** The worktree row's details card. Reads the maps above; asks `gh` for nothing of its own. */
  private readonly hoverSheets = new WorktreeHoverSheets((id) => this.hoverRead(id))
  private readonly viewerLogins = viewerLoginStore()
  /** Worktrees whose Check PR State is in flight. */
  private recheckingIDs: ReadonlySet<string> = EMPTY_SET
  private collapsedGroups: ReadonlySet<string> = EMPTY_SET
  /** Workspace ids whose worktree rows are folded away. */
  private foldedWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private openOnHoldIDs: ReadonlySet<string> = EMPTY_SET
  private runningWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private attentionWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private workingWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private doneWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private claudeMessages: Readonly<Record<string, string>> = {}
  /** Whether a `terminals:state` push has landed, which makes the catch-up read's answer stale. */
  private sawTerminalPush = false
  private selection: string | null = null
  private items: SidebarItem[] = []
  private rows = new Map<string, RowEntry>()
  private readonly disposers: Array<() => void> = []
  private disposed = false
  /** Whether the last read parsed. Every mutating menu item is absent while it did not. */
  private canMutate = true
  /** Active and idle at every launch; parked is what you opt into seeing. Not persisted. */
  private shownStates: ReadonlySet<RowState> = new Set<RowState>(['active', 'idle'])
  /** The row being dragged. An id, not an index: `config:changed` can rebuild
   * `items` mid-gesture, and a stored index would then name a different row. */
  private dragID: string | null = null
  private dropLineEl: HTMLElement | null = null
  /** Only the newest `load()` may render: two `config:changed` events in a row start two, and the
   * first can resolve last. */
  private loadGeneration = 0
  /** The app-wide claude command, shown as the settings sheet's placeholder. Refreshed by `load`. */
  private defaultClaudeCommand: string = DEFAULT_CLAUDE_COMMAND
  private closeOverlay: (() => void) | null = null
  /** Auto-pull's per-workspace status (f-171), pushed whole by `workspaces.onAutoPullChanged`. */
  private autoPullStatuses: AutoPullStatusMap = {}
  /** Mirrors `WorktreeFlowsState.creatingParentIDs`, pushed by `worktrees.onStateChanged`. */
  private creatingWorktreeParentIDs: ReadonlySet<string> = EMPTY_SET
  /** Mirrors `WorktreeFlowsState.archivingIDs`/`removingIDs` — keyed by the worktree's own id,
   *  unlike `creatingWorktreeParentIDs`, which is keyed by the parent that has no child id yet. */
  private archivingWorktreeIDs: ReadonlySet<string> = EMPTY_SET
  private removingWorktreeIDs: ReadonlySet<string> = EMPTY_SET
  /** Mirrors `WorktreeFlowsState.confirmingDirtyArchive`; the overlay below is derived from it. */
  private confirmingDirtyArchive: Workspace | null = null
  private renderedDirtyArchiveID: string | null = null
  private dirtyArchiveAlertEl: HTMLElement | null = null
  private disposeDirtyArchiveOverlay: (() => void) | null = null
  /** Mirrors `WorktreeFlowsState.errors` — only `[0]` is ever shown. */
  private worktreeFlowErrors: readonly string[] = []
  private worktreeFlowForceDeleteID: string | null = null
  /** The newest refusal from `create`/`quickCreate`/`rename` — not part of the flow queue above;
   *  the renderer holds only the latest one itself. */
  private worktreeRefusal: string | null = null
  private renderedWorktreeAlertKey: string | null = null
  private worktreeAlertEl: HTMLElement | null = null
  private disposeWorktreeAlertOverlay: (() => void) | null = null
  /** The selection the unpark prompt has already been shown for. Keep Parked is an answer, so it
   *  is not asked again until the row is selected again, or it is unparked and parked again. */
  private unparkAskedID: string | null = null
  private closeUnparkAlert: (() => void) | null = null
  readonly ready: Promise<void>
  /** Resolves once the shared store's first read has landed and this sidebar has picked it up. */
  readonly gitRepoIDsReady: Promise<void>

  constructor(
    private readonly onSelect: (workspace: Workspace | null) => void,
    gitRepos: GitRepoIDStore,
  ) {
    this.listEl = h('div', {
      class: 'sidebar-list',
      // Delegated rather than bound per row: the list outlives every row the reconcile replaces,
      // so a card can never be stranded by the row under it being rebuilt away.
      onMouseover: (event: Event) => this.onRowHover(event),
      onMouseleave: () => this.hoverSheets.leave(),
      onDragstart: (event: Event) => this.onDragStart(event),
      onDragover: (event: Event) => this.onDragOver(event),
      onDrop: (event: Event) => this.onDrop(event),
      onDragend: () => {
        this.dragID = null
        this.setDropLine(null)
      },
      onDragleave: (event: Event) => this.onDragLeave(event),
    })
    this.filterButton = h(
      'button',
      {
        type: 'button',
        class: 'sidebar-filter',
        // The name stays put and `aria-pressed` carries the state, as on the preview toggle
        // (`fileViewer.ts`). The glyph is generated content, so without a label the accessible
        // name resolves to a private-use codepoint.
        'aria-label': 'Filter workspaces by state',
        'aria-pressed': 'true',
        title: 'Filter workspaces by state',
        onClick: (event: Event) => this.openFilterMenu(event as MouseEvent),
      },
      h('i', { class: 'codicon codicon-list-filter' }),
    )
    // `.sidebar` is the scrollport, not `.sidebar-list`: the card is positioned against a row's
    // viewport rectangle, so a scroll leaves it pointing at nothing.
    this.el = h(
      'div',
      { class: 'sidebar', role: 'region', 'aria-label': 'Workspaces', onScroll: () => this.hoverSheets.hide() },
      h('div', { class: 'sidebar-toolbar' }, this.filterButton),
      this.listEl,
    )
    this.gitRepoIDs = gitRepos.ids
    this.disposers.push(
      window.steward.menu.on('menu:selectPrevious', () => this.step('previous')),
      window.steward.menu.on('menu:selectNext', () => this.step('next')),
      window.steward.terminals.onState(this.onTerminalState),
      window.steward.workspaces.onChanged(() => void this.load()),
      window.steward.workspaces.onSelect((id) => void this.selectFromMain(id)),
      window.steward.workspaces.onAutoPullChanged((statuses) => {
        this.autoPullStatuses = statuses
        this.rebuild()
      }),
      gitRepos.subscribe((ids) => {
        this.gitRepoIDs = ids
        this.rebuild()
      }),
      this.branchStore.subscribe((branches) => {
        this.branches = branches
        this.rebuild()
      }),
      this.pullRequests.subscribe(() => this.rebuild()),
      this.ciPolls.subscribe(() => this.rebuild()),
      this.viewerLogins.subscribe(() => this.rebuild()),
      window.steward.worktrees.onStateChanged((state) => {
        this.creatingWorktreeParentIDs = new Set(state.creatingParentIDs)
        this.archivingWorktreeIDs = new Set(state.archivingIDs)
        this.removingWorktreeIDs = new Set(state.removingIDs)
        this.confirmingDirtyArchive = state.confirmingDirtyArchive
        this.worktreeFlowErrors = state.errors
        this.worktreeFlowForceDeleteID = state.errorForceDeleteID
        this.rebuild()
        this.renderWorktreeAlert()
        this.renderDirtyArchiveAlert()
      }),
    )
    // Sessions already running (a reload, a second window) publish before this window subscribes. The answer carries the set as it
    // was when main read it, so a push that arrived meanwhile is newer and the answer is dropped:
    // `publishIfChanged` sends nothing for a set that has not changed, so a row this answer took
    // back would stay cold until some other change.
    window.steward.terminals
      .state()
      .then((state) => {
        if (!this.disposed && !this.sawTerminalPush) this.onTerminalState(state)
      })
      .catch(() => {})
    this.ready = this.load()
    this.gitRepoIDsReady = gitRepos.ready.then(() => {
      if (this.disposed) return
      this.gitRepoIDs = gitRepos.ids
      this.rebuild()
    })
  }

  private step(direction: Direction): void {
    const target = neighbor(this.selection, selectableRowIDs(this.items), direction)
    if (target === null) return
    this.select(target)
    this.rows.get(target)?.view.el.scrollIntoView({ block: 'nearest' })
  }

  private readonly onTerminalState = (state: TerminalState): void => {
    this.sawTerminalPush = true
    this.runningWorkspaceIDs = new Set(state.running)
    this.attentionWorkspaceIDs = new Set(state.attention)
    this.workingWorkspaceIDs = new Set(state.working)
    this.doneWorkspaceIDs = new Set(state.done)
    this.claudeMessages = state.messages
    this.rebuild()
  }

  async load(): Promise<void> {
    const generation = (this.loadGeneration += 1)
    try {
      const [workspacesResult, collapsedGroups, foldedWorktrees, openOnHold, defaultClaudeCommand] = await Promise.all([
        window.steward.workspaces.read(),
        window.steward.uiState.collapsedGroups(),
        window.steward.uiState.foldedWorktrees(),
        window.steward.uiState.openOnHold(),
        window.steward.uiState.defaultClaudeCommand(),
      ])
      if (generation !== this.loadGeneration) return
      this.defaultClaudeCommand = defaultClaudeCommand
      this.collapsedGroups = new Set(collapsedGroups)
      this.foldedWorkspaceIDs = new Set(foldedWorktrees)
      this.openOnHoldIDs = new Set(openOnHold)
      this.canMutate = workspacesResult.ok
      if (workspacesResult.ok) {
        this.workspaces = workspacesResult.workspaces
        this.setBanner(null)
      } else {
        this.setBanner(workspacesResult.error, true)
      }
    } catch (error) {
      if (generation !== this.loadGeneration) return
      this.canMutate = false
      this.setBanner(error instanceof Error ? error.message : String(error))
    }
    this.reconcileSelection()
    this.rebuild()
    // The selected workspace's own fields can have changed underneath its unchanged id — a
    // command added through the bar's own "+" is the case that surfaced this, but any edit
    // qualifies. `reconcileSelection` already cleared `selection` when the workspace is gone or
    // archived, so this only re-fires for one that still resolves.
    if (this.selection !== null) {
      const fresh = this.workspaces.find((workspace) => workspace.id === this.selection)
      if (fresh !== undefined) this.onSelect(fresh)
    }
    this.refreshLogos()
  }

  /**
   * Never awaited, and deliberately after `rebuild()` — the rule every other per-workspace git read
   * in this view already follows (`GitRepoIDStore`, the branch, PR and CI stores all render
   * first and push later). `readWorkspaceLogos` stats and runs `git` per workspace, and an untimed
   * `stat` on a dead mount or a VM that isn't up never settles: awaited in `load()`, it left the
   * sidebar with no rows at all and no rejection for the `catch` to see. That is the hang
   * `configStoreGitRepoHang.test.ts` exists to pin, and this is what keeps it off this path.
   *
   * The row key carries the logo URL, so the late `rebuild()` repaints exactly the rows that gained
   * one — and nothing at all when the answer is the same, which is the usual case.
   *
   * `loadGeneration` for the same reason every other late read here honours it: one worktree-creation
   * write starts two loads (`onChanged`, and `selectFromMain`'s own `load()`), and the older answer
   * can land last — which would leave a just-added workspace on its initial until the next write.
   */
  private refreshLogos(): void {
    const generation = this.loadGeneration
    void window.steward.workspaces.logos().then(
      (logos) => {
        if (this.disposed || generation !== this.loadGeneration) return
        this.logos = logos
        this.rebuild()
      },
      // A logo is decoration: a failed read keeps the initials and must never reach the banner.
      () => {},
    )
  }

  /**
   * A workspace removed or archived while it was selected leaves the workspace column rendering a
   * row that is no longer in the sidebar — sessions and all. Archived counts: an archived worktree
   * is still in the list but has no row.
   */
  private reconcileSelection(): void {
    if (this.selection === null) return
    const selected = this.workspaces.find((workspace) => workspace.id === this.selection)
    if (selected !== undefined && !isArchived(selected)) return
    this.closeUnparkAlert?.()
    this.selection = null
    this.onSelect(null)
  }

  /**
   * `hint` is true only for a failed *config read* — a parse error the user can act on. The catch
   * branch (the IPC call itself rejected: no handler registered, a thrown main-process bug) is not
   * a config problem, so it gets the raw message and no hint.
   */
  private setBanner(message: string | null, hint = false): void {
    if (this.disposed) return
    if (this.bannerEl) {
      this.bannerEl.remove()
      this.bannerEl = null
    }
    if (message === null) return
    // The title carries the whole message because the collapsed rail has room for the warning
    // glyph alone, and this banner is the only surface a config error ever reaches.
    this.bannerEl = h(
      'div',
      { class: 'sidebar-banner', role: 'alert', title: hint ? `${message}\n\n${CONFIG_ERROR_HINT}` : message },
      h('i', { class: 'codicon codicon-warning' }),
      h('span', { class: 'sidebar-banner__message' }, message),
      hint ? h('span', { class: 'sidebar-banner__hint' }, CONFIG_ERROR_HINT) : null,
    )
    this.el.insertBefore(this.bannerEl, this.listEl)
  }

  private select(id: string): void {
    this.hoverSheets.hide()
    this.selection = id
    this.unparkAskedID = null
    this.rebuild()
    this.onSelect(this.workspaces.find((workspace) => workspace.id === id) ?? null)
  }

  /** Every workspace with a row, the ones the filter hides too: what ⌘O lists. */
  get openableWorkspaces(): Workspace[] {
    return this.workspaces.filter((workspace) => !isArchived(workspace))
  }

  /** Selects a row the filter, a collapsed group or a fold may hide: `buildSidebarItems` always shows the selected one. */
  open(id: string): void {
    if (!this.openableWorkspaces.some((workspace) => workspace.id === id)) return
    this.select(id)
    this.rows.get(id)?.view.el.scrollIntoView({ block: 'nearest' })
  }

  /** Home is the absence of a selection: the main area shows the home view whenever nothing is selected. */
  showHome(): void {
    if (this.selection === null) return
    this.hoverSheets.hide()
    this.closeUnparkAlert?.()
    this.selection = null
    this.unparkAskedID = null
    this.rebuild()
    this.onSelect(null)
  }

  private toggleGroup(name: string): void {
    const existing = names(rootWorkspaces(this.workspaces))
    const updated = togglingCollapse(name, [...this.collapsedGroups], existing)
    this.collapsedGroups = new Set(updated)
    window.steward.uiState.setCollapsedGroups(updated).catch((error: unknown) => {
      console.warn('Failed to save collapsed groups', error)
    })
    this.rebuild()
  }

  /** The twin of `toggleGroup`, over ids instead of names: `togglingCollapse` is a plain set flip
   *  with a prune, so it serves both and a second copy would only drift. */
  private toggleFold(id: string): void {
    const existing = this.workspaces.map((workspace) => workspace.id)
    const updated = togglingCollapse(id, [...this.foldedWorkspaceIDs], existing)
    this.foldedWorkspaceIDs = new Set(updated)
    window.steward.uiState.setFoldedWorktrees(updated).catch((error: unknown) => {
      console.warn('Failed to save folded worktrees', error)
    })
    this.rebuild()
  }

  /** `toggleFold` for the On Hold groups, over the ids of the open ones. */
  private toggleOnHoldGroup(rootID: string): void {
    const existing = this.workspaces.map((workspace) => workspace.id)
    const updated = togglingCollapse(rootID, [...this.openOnHoldIDs], existing)
    this.openOnHoldIDs = new Set(updated)
    window.steward.uiState.setOpenOnHold(updated).catch((error: unknown) => {
      console.warn('Failed to save open On Hold groups', error)
    })
    this.rebuild()
  }

  /** Every input `buildRow` reads. A row whose key is unchanged keeps its element; `rebuild` then sets `data-working` on it. */
  private rowKey(item: SidebarItem): string {
    if (item.kind === 'group') {
      return JSON.stringify([
        'group',
        item.name,
        item.rootIDs.length,
        item.needsAttention,
        this.collapsedGroups.has(item.name),
        this.canDrag(),
      ])
    }
    if (item.kind === 'onHold') {
      return JSON.stringify(['onHold', item.count, item.needsAttention, this.openOnHoldIDs.has(item.rootID)])
    }
    const pr = item.kind === 'worktree' ? this.pullRequestState(item.workspace) : null
    const parts = [
      item.kind,
      item.workspace.name,
      item.workspace.path,
      item.workspace.displayPath,
      item.workspace.plainWorktree,
      item.id === this.selection,
      nameStyle(item.id, this.runningWorkspaceIDs, this.attentionWorkspaceIDs, this.doneWorkspaceIDs),
      this.gitRepoIDs.has(item.id),
      item.kind === 'workspace' ? this.logos[item.id] ?? null : null,
      this.canDrag(),
      this.branches[item.id] ?? null,
      // The auto-pull glyph, message included: a failure whose message changed is a different
      // tooltip, and a key that stopped at the kind would keep showing the stale one.
      this.autoPullStatuses[item.id] ?? null,
      // The "+"'s presence and the spinner: miss either and a state push the key can't see
      // never re-renders the row.
      item.kind === 'workspace' && this.canMutate && this.canAddWorktree(item.workspace),
      this.creatingWorktreeParentIDs.has(item.id),
      // A worktree row's own spinner. Same rule as the two above: a flag `buildRow`
      // reads and the key does not sees a reused row and never appears.
      this.isWorktreeBusy(item.id),
      // The work-status glyph: an approval auto-clear, or a Work Status ▸ pick, changes only this.
      item.workspace.workStatus,
      pr?.pullRequest ?? null,
      pr?.ciStatus ?? null,
      pr?.approval ?? null,
      pr?.rechecking ?? false,
      // The fold chevron: its presence, its direction, and the mark a hidden worktree's attention puts
      // on it. All three change with no other input to this row moving.
      item.kind === 'workspace' && item.worktreeCount,
      item.kind === 'workspace' && item.hiddenAttention,
      this.foldedWorkspaceIDs.has(item.id),
    ]
    return JSON.stringify(parts)
  }

  /**
   * The PR inputs a worktree row renders. The login map can land after the poll of the same tick, so
   * until the login for this row's host is known approval is `null`.
   */
  private pullRequestState(workspace: Workspace): {
    pullRequest: WorktreePullRequest | null
    ciStatus: WorktreeCIStatus | null
    approval: PullRequestApproval | null
    rechecking: boolean
  } {
    const poll = this.pollFor(workspace.id)
    const viewerLogin = viewerLoginFor(workspace, this.viewerLogins.value)
    return {
      pullRequest: this.shownPullRequestFor(workspace.id),
      ciStatus: poll?.ciStatus ?? null,
      approval: poll === null ? null : pullRequestApproval(poll, viewerLogin),
      rechecking: this.recheckingIDs.has(workspace.id),
    }
  }

  /** Whether `workspace` can host a new worktree — the gate behind the row's "+"
   *  (`:1108-1110`). A remote workspace can host a *git* worktree but not a *plain* one: a
   *  prefixed command drops the Claude session pinning two panes would otherwise depend on. */
  private canAddWorktree(workspace: Workspace): boolean {
    return workspace.remoteCommand === null || this.gitRepoIDs.has(workspace.id)
  }

  /** Whether a worktree row has a flow in flight — the dirty check before an archive, or a
   *  permanent delete. One flag for both: the row shows the same spinner either way. */
  private isWorktreeBusy(id: string): boolean {
    return this.archivingWorktreeIDs.has(id) || this.removingWorktreeIDs.has(id)
  }

  private buildRow(item: SidebarItem): View {
    if (item.kind === 'group') {
      return groupHeaderRow(item, {
        collapsed: this.collapsedGroups.has(item.name),
        needsAttention: item.needsAttention,
        draggable: this.canDrag(),
        onToggle: () => this.toggleGroup(item.name),
      })
    }
    if (item.kind === 'onHold') {
      return onHoldHeaderRow(item, {
        open: this.openOnHoldIDs.has(item.rootID),
        onToggle: () => this.toggleOnHoldGroup(item.rootID),
      })
    }
    const selected = item.id === this.selection
    const style = nameStyle(item.id, this.runningWorkspaceIDs, this.attentionWorkspaceIDs, this.doneWorkspaceIDs)
    const onSelect = () => this.select(item.id)
    // By id, not by the captured `item`: a reused row holds the workspace as it was when the row
    // was built, and the menu has to be built from the current one.
    const onContextMenu = (event: MouseEvent) => this.openRowMenu(item.id, event)
    return item.kind === 'workspace'
      ? workspaceRow(item, {
          selected,
          style,
          onSelect,
          onContextMenu,
          isGitRepo: this.gitRepoIDs.has(item.id),
          draggable: this.canDrag(),
          onAddWorktree:
            this.canMutate && this.canAddWorktree(item.workspace)
              ? (shiftHeld) => this.onAddWorktreeClick(item.workspace, shiftHeld)
              : null,
          isCreatingWorktree: this.creatingWorktreeParentIDs.has(item.id),
          autoPullStatus: this.autoPullStatuses[item.id] ?? null,
          logoURL: this.logos[item.id] ?? null,
          folded: this.foldedWorkspaceIDs.has(item.id),
          onToggleFold: () => this.toggleFold(item.id),
        })
      : worktreeRow(item, {
          selected,
          style,
          draggable: this.canDrag(),
          onSelect,
          onContextMenu,
          branch: this.branches[item.id] ?? null,
          busy: this.isWorktreeBusy(item.id),
          autoPullStatus: this.autoPullStatuses[item.id] ?? null,
          ...this.pullRequestState(item.workspace),
        })
  }

  /** The sidebar row's "+". `quickCreate` does the whole repo-vs-plain decision and the name
   *  generation in main — the renderer only decides sheet-or-not. `shiftHeld` is read at click time,
   *  never stored. */
  private onAddWorktreeClick(workspace: Workspace, shiftHeld: boolean): void {
    if (shiftHeld) {
      void window.steward.worktrees.quickCreate(workspace.id).then((refusal) => this.showWorktreeRefusal(refusal))
      return
    }
    this.openNewWorktreeSheetFor(workspace)
  }

  /**
   * The prefill is computed synchronously from the children already in `this.workspaces`, so the
   * sheet opens without a git round trip. The sheet's own async `loadUsedNames` corrects the
   * validation label a moment later if the suggestion collides.
   */
  private openNewWorktreeSheetFor(workspace: Workspace): void {
    this.closeCurrentOverlay()
    const childNames = worktreesOf(this.workspaces, workspace.id).map((child) => child.name)
    const isPlainWorktree = !this.gitRepoIDs.has(workspace.id)
    const id = workspace.id
    this.closeOverlay = openNewWorktreeSheet({
      parentName: workspace.name,
      parentPath: expandTilde(workspace.path, window.steward.home),
      isPlainWorktree,
      suggestedName: nextSuggestedWorktreeName(new Set(childNames), ''),
      // `null` ("could not tell") passes straight through — `UsedNames` already carries
      // that state, so there is no need to hide it behind a promise that never settles.
      loadUsedNames: () =>
        window.steward.worktrees.usedNames(workspace.id).then((names) => (names === null ? null : new Set(names))),
      loadExistingWorktrees: () => window.steward.worktrees.existing(workspace.id),
      showsIssues: showsIssueTab(showsIssues(workspace), isPlainWorktree, resolvedIssueSource(workspace)),
      issueSource: issuesSourceFor(workspace, NO_ROW_ACTIONS),
      showsPullRequests: resolvedPullRequestsFilter(workspace) !== 'noPullRequests',
      loadPullRequests: () => window.steward.remoteLists.pullRequests(id),
      searchPullRequests: (query) => window.steward.remoteLists.searchPullRequests(id, query),
      linearKeyStatus: () => window.steward.linear.keyStatus(),
      saveLinearKey: (key) => window.steward.linear.saveKey(key),
      lookUpLinearIssue: (identifier) => window.steward.linear.lookUp(identifier),
      onCreate: (source, folder) => {
        void window.steward.worktrees
          .create(workspace.id, source, folder)
          .then((refusal) => this.showWorktreeRefusal(refusal))
      },
    })
  }

  showWorktreeRefusal(refusal: string | null): void {
    // A `create`/`quickCreate`/`rename` promise can land after `dispose()` — `rebuild()` and
    // `load()` both bail the same way; this must too, or it re-appends an alert to a detached
    // root and registers an overlay nothing will ever unregister.
    if (this.disposed || refusal === null) return
    this.worktreeRefusal = refusal
    this.renderWorktreeAlert()
  }

  /**
   * Derived from state, never toggled: the shown message is the local refusal slot when one
   * is set — the direct feedback for whatever the user just clicked — else the oldest queued flow
   * error. A second source arriving while one is shown leaves it alone; dismissing reveals
   * whichever is left.
   *
   * That one-surface rule extends past the three error sources to the dirty-archive
   * confirmation: both are `.sidebar-alert-backdrop` at the same z-index, so showing both at once
   * would stack two indistinguishable backdrops with only the top one answerable. The confirmation
   * (or the unpark prompt, `offerUnpark`) is the one the user is answering, so it wins; the message is kept, not dropped, and this
   * re-renders from its sources on the push that clears the confirmation.
   */
  private renderWorktreeAlert(): void {
    const message =
      this.confirmingDirtyArchive !== null || this.closeUnparkAlert !== null ? null : this.worktreeRefusal ?? this.worktreeFlowErrors[0] ?? null
    const forceDeleteID = this.worktreeRefusal === null ? this.worktreeFlowForceDeleteID : null
    const key = message === null ? null : `${forceDeleteID ?? ''}\n${message}`
    if (key === this.renderedWorktreeAlertKey) return
    this.renderedWorktreeAlertKey = key
    this.disposeWorktreeAlertOverlay?.()
    this.disposeWorktreeAlertOverlay = null
    this.worktreeAlertEl?.remove()
    this.worktreeAlertEl = null
    if (message === null) return

    // Routes to the source actually showing: a flow error drops the oldest queued one; a
    // local refusal just clears the slot. Both OK and Escape call this — never a bare unmount.
    // After Force Delete it does nothing: main drops that error itself, so a dismiss would drop the next one.
    let forceDeleteSent = false
    const dismiss = (): void => {
      if (forceDeleteSent) return
      if (this.worktreeRefusal !== null) {
        this.worktreeRefusal = null
        this.renderWorktreeAlert()
      } else {
        window.steward.worktrees.dismissError()
      }
    }
    const spec: AlertSpec =
      forceDeleteID === null
        ? {
            title: 'Worktree Error',
            message,
            buttons: [
              { label: 'Copy', run: () => copyToClipboard(message) },
              { label: 'OK', kind: 'cancel', run: dismiss },
            ],
          }
        : {
            title: 'Worktree Error',
            message: `${message}\n\nForce Delete deletes the folder and every change in it. You cannot undo it.`,
            buttons: [
              { label: 'Copy', run: () => copyToClipboard(message) },
              { label: 'Cancel', kind: 'cancel', run: dismiss },
              {
                label: 'Force Delete',
                kind: 'destructive',
                // Once only: the alert stays up until main's push, and a second click would find the offer gone.
                run: () => {
                  if (forceDeleteSent) return
                  forceDeleteSent = true
                  void window.steward.worktrees.forceDelete(forceDeleteID).then((refusal) => this.showWorktreeRefusal(refusal))
                },
              },
            ],
          }
    this.worktreeAlertEl = alertElement(spec, 'sidebar-alert-backdrop')
    const unregister = registerOverlay()
    // No outside-click close: this alert is modal. Escape routes through the same `dismiss`
    // an OK click uses.
    const unbindEscape = onDocumentEscape(dismiss)
    this.disposeWorktreeAlertOverlay = () => {
      unregister()
      unbindEscape()
    }
    this.el.append(this.worktreeAlertEl)
  }

  /**
   * Typing into a parked workspace's terminal asks to unpark it (#110). A worktree of a parked root
   * unparks the root, since that is where its mark lives. The key that triggered the prompt has
   * already reached the pty; focus moves onto the dialog so the keys after it do not, and a stray
   * Enter cannot answer it. Focus goes back to the terminal when it closes.
   */
  offerUnpark(id: string): void {
    if (this.disposed || !this.canMutate || id === this.unparkAskedID || isOverlayOpen()) return
    const workspace = this.workspaces.find((candidate) => candidate.id === id)
    if (workspace === undefined || workspace.permanent) return
    const parent = this.workspaces.find((candidate) => candidate.id === workspace.parentID)
    const target = parent?.parked === true ? parent : workspace.parked ? workspace : null
    if (target === null) return
    this.unparkAskedID = id

    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const close = (): void => {
      if (this.closeUnparkAlert === null) return
      this.closeUnparkAlert = null
      unregister()
      unbindEscape()
      el.remove()
      returnFocus?.focus()
      if (!this.disposed) this.renderWorktreeAlert()
    }
    const el = alertElement(
      {
        title: `Unpark “${target.name}”?`,
        message: 'It is parked, and you are typing in it.',
        buttons: [
          {
            label: 'Unpark',
            run: () => {
              close()
              this.unparkAskedID = null
              this.mutate({ op: 'setParked', id: target.id, parked: false })
            },
          },
          { label: 'Keep Parked', kind: 'cancel', run: close },
        ],
      },
      'sidebar-alert-backdrop',
    )
    const unregister = registerOverlay()
    const unbindEscape = onDocumentEscape(close)
    this.closeUnparkAlert = close
    this.el.append(el)
    const dialog = el.querySelector<HTMLElement>('[role="alertdialog"]')!
    dialog.tabIndex = -1
    dialog.focus()
  }

  /**
   * The dirty-archive confirmation (`WorkspaceListView.swift:946-975`): archiving keeps the worktree
   * on disk, but starts the retention clock that force-discards its uncommitted work a week later,
   * so a dirty one asks first.
   *
   * Derived from the pushed `confirmingDirtyArchive`, never toggled locally, and keyed by id so a
   * push that leaves the same worktree up does not remount the overlay under the pointer. Escape
   * and a backdrop click advance the queue exactly as Cancel does — `advanceDirtyArchiveQueue` is
   * idempotent, so the duplicate call a button press plus a dismissal makes is harmless.
   */
  private renderDirtyArchiveAlert(): void {
    const worktree = this.disposed ? null : this.confirmingDirtyArchive
    const id = worktree?.id ?? null
    if (id === this.renderedDirtyArchiveID) return
    this.renderedDirtyArchiveID = id
    this.disposeDirtyArchiveOverlay?.()
    this.disposeDirtyArchiveOverlay = null
    this.dirtyArchiveAlertEl?.remove()
    this.dirtyArchiveAlertEl = null
    if (worktree === null) return

    const advance = (): void => window.steward.worktrees.advanceDirtyArchive()
    const spec: AlertSpec = {
      title: 'Archive worktree with uncommitted changes?',
      message: dirtyArchiveMessage(worktree.name),
      buttons: [
        {
          label: 'Archive',
          kind: 'destructive',
          // One call, not a commit followed by an advance: the second would race the push that
          // unmounts this overlay, so main does both (`worktrees:archive`'s `commit` argument).
          run: () =>
            void window.steward.worktrees
              .commitArchive(worktree.id)
              .then((refusal) => this.showWorktreeRefusal(refusal)),
        },
        { label: 'Cancel', kind: 'cancel', run: advance },
      ],
    }
    const el = alertElement(spec, 'sidebar-alert-backdrop')
    // Unlike the worktree-error alert, which is modal: any dismissal advances the queue.
    el.addEventListener('click', (event: Event) => {
      if (event.target === el) advance()
    })
    const unregister = registerOverlay()
    const unbindEscape = onDocumentEscape(advance)
    this.disposeDirtyArchiveOverlay = () => {
      unregister()
      unbindEscape()
    }
    this.dirtyArchiveAlertEl = el
    this.el.append(el)
  }

  /**
   * A keyed reconcile, not a rebuild: this now runs on every status change and every process exit,
   * and recreating each row would destroy the click target under the pointer mid-click.
   */
  private rebuild(): void {
    if (this.disposed) return
    const items = buildSidebarItems({
      workspaces: this.workspaces,
      selection: this.selection,
      shownStates: this.shownStates,
      runningWorkspaceIDs: this.runningWorkspaceIDs,
      attentionWorkspaceIDs: this.attentionWorkspaceIDs,
      collapsedGroups: this.collapsedGroups,
      foldedWorkspaceIDs: this.foldedWorkspaceIDs,
      openOnHoldIDs: this.openOnHoldIDs,
    })
    this.items = items

    this.rows = reconcileRows(
      this.listEl,
      this.rows,
      items,
      (item) => item.id,
      (item) => this.rowKey(item),
      (item) => this.buildRow(item),
    )
    // An attribute on the row, not an input to its key: `working` changes on every turn, and replacing a
    // row drops its keyboard focus and the `dragend` of a drag that started on it.
    for (const [id, row] of this.rows) {
      row.view.el.toggleAttribute('data-working', this.workingWorkspaceIDs.has(id))
    }
    this.renderFilterEmpty()
    // After the reconcile, so an open card re-anchors onto the row this pass produced rather than
    // onto the one it replaced. See `WorktreeHoverSheets.refresh`.
    this.hoverSheets.refresh()
  }

  /**
   * Why the sidebar is blank, when the filter is the reason (`WorkspaceListView.swift:1038-1049`).
   * A sibling of the list rather than a row in it: `rowAt` indexes `listEl.children` straight into
   * `items`, and a row that is not an item would misname every drop.
   *
   * It stays out of the rail, which has no room for a sentence — there the lit chip is the whole
   * of the explanation, as it is whenever the filter merely shortens the list.
   */
  private renderFilterEmpty(): void {
    if (!this.isFiltering() || this.items.length > 0) {
      this.filterEmptyEl?.remove()
      this.filterEmptyEl = null
      return
    }
    if (this.filterEmptyEl !== null) return
    this.filterEmptyEl = h(
      'div',
      { class: 'sidebar-empty' },
      h('div', { class: 'sidebar-empty__detail' }, 'No workspace is in a state the filter shows.'),
      // The way out, where the user is looking — rather than sending them back to a 24px glyph.
      h(
        'button',
        { type: 'button', class: 'panel-button', onClick: () => this.setShownStates(ROW_STATES) },
        'Show All Workspaces',
      ),
    )
    this.el.append(this.filterEmptyEl)
  }

  /**
   * The state filter (f-102), picked from the filter button's menu. It lives here rather than as a
   * `rebuild()` constant because reordering has to be refused while any state is hidden.
   */
  setShownStates(states: Iterable<RowState>): void {
    this.shownStates = new Set(states)
    // `aria-pressed` is the whole of the lit state: the stylesheet keys the chip off it too, so
    // there is no second copy to fall out of step with it.
    this.filterButton.setAttribute('aria-pressed', String(this.isFiltering()))
    this.rebuild()
  }

  private isFiltering(): boolean {
    return this.shownStates.size < ROW_STATES.length
  }

  /** One pick per opening, as every other menu here: `openContextMenu` closes on a pick. */
  private openFilterMenu(event: MouseEvent): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openContextMenu(
      event,
      ROW_STATES.map((state) => ({
        label: ROW_STATE_LABEL[state],
        checked: this.shownStates.has(state),
        run: () => {
          const next = new Set(this.shownStates)
          if (!next.delete(state)) next.add(state)
          this.setShownStates(next)
        },
      })),
    )
  }

  /**
   * A drop resolved against a filtered list anchors to rows that are not all rendered, and
   * a list that would not parse cannot be written at all. The gesture is refused outright in both
   * cases rather than corrected.
   */
  private canDrag(): boolean {
    return this.canMutate && !this.isFiltering()
  }

  /**
   * Arms, re-aims or cancels the hover sheet. A `mouseover` anywhere but on a worktree row — the
   * gaps between rows, a workspace row, a group header — counts as leaving: only worktrees have one.
   */
  private onRowHover(event: Event): void {
    const row = this.rowAt(event.target)
    const item = row === null ? undefined : this.items[row.index]
    if (item === undefined || item.kind !== 'worktree') {
      this.hoverSheets.leave()
      return
    }
    this.hoverSheets.enter(item.id)
  }

  /**
   * What the hover sheet draws and the row it hangs off, read at the moment the card is drawn
   * rather than when the pointer arrived.
   *
   * The row comes out of `this.rows`, which the reconcile keeps current, and never out of the
   * element the pointer entered: a rebuild in between replaces that element, and a detached one
   * measures as an all-zero rectangle. `null` for a worktree that has left the list meanwhile —
   * archived, removed, folded away or filtered out — which closes the card.
   */
  private hoverRead(id: string): WorktreeHoverRead | null {
    const workspace = this.workspaces.find((candidate) => candidate.id === id)
    const anchor = this.rows.get(id)?.view.el
    if (workspace === undefined || anchor === undefined) return null
    const poll = this.pollFor(id)
    return {
      anchor,
      details: {
        name: workspace.name,
        claudeMessage: this.claudeMessages[id] ?? null,
        branch: this.branches[id] ?? null,
        pullRequest: this.shownPullRequestFor(id),
        checkCounts: poll?.checkCounts ?? null,
        reviewers: poll === null ? [] : reviewersOf(poll),
      },
    }
  }

  /** The row element under `target`, and its index into `items` — which is also its DOM position. */
  private rowAt(target: EventTarget | null): { el: HTMLElement; index: number } | null {
    if (!(target instanceof Element)) return null
    const el = target.closest('.sidebar-row')
    if (!(el instanceof HTMLElement) || el.parentElement !== this.listEl) return null
    const index = [...this.listEl.children].indexOf(el)
    return index === -1 ? null : { el, index }
  }

  private onDragStart(event: Event): void {
    const row = this.rowAt(event.target)
    const item = row === null ? undefined : this.items[row.index]
    if (!this.canDrag() || item === undefined) {
      event.preventDefault()
      return
    }
    // No `mouseover` or `mouseleave` fires during a drag, so a card or its timer would outlive the hover.
    this.hoverSheets.hide()
    this.dragID = item.id
    // Read off the event rather than through `instanceof DragEvent`, which happy-dom does not define.
    const transfer = (event as DragEvent).dataTransfer
    if (transfer) {
      transfer.effectAllowed = 'move'
      transfer.setData(ROW_DRAG_TYPE, this.dragID)
    }
  }

  /** `to` from the pointer, and nothing else — every rule about the drop lives in `resolveDrop`. */
  private insertionFor(event: Event): number | null {
    const row = this.rowAt(event.target)
    if (row === null || !(event instanceof MouseEvent)) return null
    return insertionIndex(row.index, row.el.getBoundingClientRect(), event.clientY)
  }

  /** Where the dragged row sits *now*, or `null` once it has left the list. */
  private dragIndex(): number | null {
    if (this.dragID === null) return null
    const index = this.items.findIndex((item) => item.id === this.dragID)
    return index === -1 ? null : index
  }

  private onDragOver(event: Event): void {
    if (isForeignDrag(event)) return
    const from = this.dragIndex()
    if (from === null) return
    const to = this.insertionFor(event)
    if (to === null) return
    // Without this the drop event never fires: the default is "reject".
    event.preventDefault()
    const move = resolveDrop(this.items, [from], to)
    const transfer = (event as DragEvent).dataTransfer
    // The cursor and the line say the same thing: a group snaps past most gaps, so a refused
    // position is the common case rather than an edge of the list.
    if (transfer) transfer.dropEffect = move === null ? 'none' : 'move'
    this.setDropLine(move?.at ?? null)
  }

  private onDragLeave(event: Event): void {
    // Crossing from one row to another inside the list is not a leave.
    const related = (event as DragEvent).relatedTarget
    if (related instanceof Node && this.listEl.contains(related)) return
    this.setDropLine(null)
  }

  private onDrop(event: Event): void {
    if (isForeignDrag(event)) return
    const from = this.dragIndex()
    this.dragID = null
    this.setDropLine(null)
    if (from === null) return
    const to = this.insertionFor(event)
    if (to === null) return
    event.preventDefault()
    const move = resolveDrop(this.items, [from], to)
    if (move === null) return
    if (this.items[from]!.kind === 'worktree') {
      this.mutate({ op: 'moveWorktree', id: move.ids[0]!, beforeID: move.before })
      return
    }
    this.mutate({ op: 'moveRoots', ids: [...move.ids], beforeID: move.before, group: move.group })
  }

  /** One line, drawn on the row the block would land in front of — or under the last row, appending. */
  private setDropLine(to: number | null): void {
    this.dropLineEl?.removeAttribute('data-drop')
    this.dropLineEl = null
    if (to === null) return
    const above = to < this.listEl.children.length
    const el = this.listEl.children[above ? to : this.listEl.children.length - 1]
    if (!(el instanceof HTMLElement)) return
    el.setAttribute('data-drop', above ? 'above' : 'below')
    this.dropLineEl = el
  }

  private async selectFromMain(id: string): Promise<void> {
    // Re-read first: the write that produced this id broadcast `config:changed` a tick ago, and
    // the load it started has not landed yet — so the row would not be found.
    await this.load()
    const workspace = this.workspaces.find((candidate) => candidate.id === id)
    if (workspace === undefined || isArchived(workspace)) return
    this.select(id)
  }

  private mutate(mutation: Mutation): void {
    void window.steward.workspaces
      .mutate(mutation)
      .then((outcome) => {
        // A refused mutation is a no-op the UI already prevents (an unchanged name, a blank
        // group); a failed one is a write that did not land, which the user has to be told about.
        if (outcome.outcome === 'failed') this.setBanner(outcome.error)
      })
      .catch((error: unknown) => this.setBanner(error instanceof Error ? error.message : String(error)))
  }

  closeCurrentOverlay(): void {
    this.closeOverlay?.()
    this.closeOverlay = null
  }

  private openRowMenu(id: string, event: MouseEvent): void {
    const workspace = this.workspaces.find((candidate) => candidate.id === id)
    if (workspace === undefined) return
    this.closeCurrentOverlay()
    // A right-click does not move the pointer off the row, so nothing else would take the card
    // away — and it is 350px wide, drawn beside the row the menu opens on.
    this.hoverSheets.hide()
    const isRoot = rootWorkspaces(this.workspaces).some((root) => root.id === id)
    const isGitRepo = this.gitRepoIDs.has(id)
    const isRunning = this.runningWorkspaceIDs.has(id)
    const actions = this.rowActions(workspace)
    const parent = this.workspaces.find((candidate) => candidate.id === workspace.parentID)
    const park: ParkState = workspace.permanent
      ? 'permanent'
      : parent?.parked === true
        ? 'parentParked'
        : workspace.parked
          ? 'parked'
          : 'unparked'
    // A worktree row's own "Rename…" routes to the branch-rename sheet or the plain
    // workspace-name prompt depending on what's known about it — a root row always gets the latter.
    const entries = isRoot
      ? workspaceMenuEntries(actions, this.canMutate, isGitRepo, isRunning, park)
      : worktreeMenuEntries(
          { ...actions, rename: () => this.renameWorktreeRow(workspace) },
          this.canMutate,
          isGitRepo,
          {
            pullRequestNumber: this.shownPullRequestFor(id)?.number ?? null,
            branchKnown: Object.hasOwn(this.branches, id),
          },
          isRunning,
          park,
          workspace.onHold,
        )
    this.closeOverlay = openContextMenu(event, entries)
  }

  /**
   * Routes by whether a branch is known. The menu item is gated on `canMutate` and a known
   * branch, plus an explicit `plainWorktree` guard, because a plain worktree shares its parent's
   * folder and
   * `flows.renameBranch` resolves the branch by running `currentBranch` **on that shared folder** —
   * so a hand-edited `plainWorktree: true` row under a git parent would rename the parent's branch,
   * not its own. Two guards at a destructive boundary.
   */
  private renameWorktreeRow(workspace: Workspace): void {
    const branch = this.branches[workspace.id] ?? null
    if (workspace.plainWorktree || branch === null) {
      this.promptRename(workspace)
      return
    }
    this.closeCurrentOverlay()
    // The branch cache — cheap, no git call, best effort; git still catches what the cache
    // does not track. No self-exclusion: `classifyWorktreeName` returns 'unchanged' for the
    // current branch before it ever reaches the taken-name check, so including this worktree's
    // own entry here can never make its own name read as taken.
    const usedNames = new Set(Object.values(this.branches))
    this.closeOverlay = openRenameBranchSheet({
      currentBranch: branch,
      usedNames,
      onRename: (name) => {
        void window.steward.worktrees
          .rename(workspace.id, name)
          .then((refusal) => this.showWorktreeRefusal(refusal))
      },
    })
  }

  private rowActions(workspace: Workspace): RowMenuActions {
    return {
      rename: () => this.promptRename(workspace),
      openGroupMenu: (event) => this.openGroupMenu(workspace, event),
      openWorkStatusMenu: (event) => this.openWorkStatusMenu(workspace, event),
      openSettings: () => this.openSettingsForWorkspace(workspace),
      copyPath: () => copyToClipboard(workspace.path),
      reveal: () => window.steward.files.reveal(workspace.id, workspace.path),
      remove: () => void this.removeWorkspace(workspace),
      // Through the flows, never the bare `{ op: 'archive' }` mutation: that wrote the stamp and
      // nothing else, so a dirty worktree lost its uncommitted work to the purge with no warning
      // and its session was left running with no row to reach it through. `commitArchive` is what
      // uses the mutation now.
      archive: () =>
        void window.steward.worktrees.archive(workspace.id).then((refusal) => this.showWorktreeRefusal(refusal)),
      openOnGitHub: () => window.steward.external.openOnGitHub(workspace.id),
      openInVSCode: () => window.steward.external.openInVSCode(workspace.id),
      openInITerm: () => window.steward.external.openInITerm(workspace.id),
      openPullRequest: () => window.steward.external.openPullRequest(workspace.id),
      copyPullRequestLink: () => {
        const pullRequest = this.shownPullRequestFor(workspace.id)
        if (pullRequest !== null) copyToClipboard(pullRequestMarkdownLink(pullRequest))
      },
      checkPullRequestState: () => void this.checkPullRequestState(workspace.id),
      setToIdle: () => window.steward.terminals.stop(workspace.id),
      togglePark: () => {
        if (workspace.parked) this.unparkAskedID = null
        else window.steward.terminals.stop(workspace.id)
        this.mutate({ op: 'setParked', id: workspace.id, parked: !workspace.parked })
      },
      toggleOnHold: () => {
        // On Hold unparks too.
        if (workspace.parked) this.unparkAskedID = null
        this.mutate({ op: 'setOnHold', id: workspace.id, onHold: !workspace.onHold })
      },
      togglePermanent: () => this.mutate({ op: 'setPermanent', id: workspace.id, permanent: !workspace.permanent }),
    }
  }

  private shownPullRequestFor(id: string): WorktreePullRequest | null {
    return shownPullRequest(id, this.ciPolls.value, this.pullRequests.value)
  }

  private pollFor(id: string): WorktreeCIPoll | null {
    const polls = this.ciPolls.value
    return Object.hasOwn(polls, id) ? polls[id]! : null
  }

  private async checkPullRequestState(id: string): Promise<void> {
    if (this.recheckingIDs.has(id)) return
    this.recheckingIDs = new Set([...this.recheckingIDs, id])
    this.rebuild()
    try {
      await window.steward.workspaces.recheckPullRequest(id)
    } catch {
      // Main never rejects; a broken bridge must still end the spinner.
    } finally {
      this.recheckingIDs = new Set([...this.recheckingIDs].filter((candidate) => candidate !== id))
      this.rebuild()
    }
  }

  /** A second menu rather than a submenu: `openContextMenu` has none, and this task adds none. */
  private openGroupMenu(workspace: Workspace, event: MouseEvent): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openContextMenu(
      event,
      groupMenuEntries(
        workspace,
        this.workspaces,
        (group) => this.mutate({ op: 'setGroup', id: workspace.id, group }),
        () => this.promptNewGroup(workspace),
      ),
    )
  }

  private openWorkStatusMenu(workspace: Workspace, event: MouseEvent): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openContextMenu(
      event,
      workStatusMenuEntries(workspace, (status: WorkStatus | null) =>
        this.mutate({ op: 'setWorkStatus', id: workspace.id, status }),
      ),
    )
  }

  /** File ▸ Workspace Settings…: the selected row's own settings prompt. */
  openSettingsForSelected(): void {
    const workspace = this.workspaces.find((candidate) => candidate.id === this.selection)
    if (workspace === undefined) return
    this.openSettingsForWorkspace(workspace)
  }

  /** The command bar's "+" is disabled while this is false — the same read `canMutate`
   * already answers for every mutating sidebar affordance. */
  get canMutateNow(): boolean {
    return this.canMutate
  }

  /** A row's Settings… item, File ▸ Workspace Settings… and the command bar's "+" all open this. */
  openSettingsForWorkspace(workspace: Workspace): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openSettingsPrompt({
      initial: {
        claudeCommand: workspace.claudeCommand ?? '',
        remoteCommand: workspace.remoteCommand ?? '',
        ghCommand: workspace.ghCommand ?? '',
        browserURL: workspace.browserURL ?? '',
        archiveCommand: workspace.archiveCommand ?? '',
        autoPullOnActivate: autoPullsOnActivate(workspace),
        commands: commandList(workspace),
        issuesEnabled: showsIssues(workspace),
        issueSource: resolvedIssueSource(workspace),
        fizzyBoardID: workspace.fizzyBoardID ?? '',
        pullRequestsFilter: resolvedPullRequestsFilter(workspace),
      },
      // A plain worktree shares its parent's folder and depends on Claude session pinning, which a
      // remote prefix breaks — the sheet must not offer a way to set one by hand when
      // `setWorkspaceSettings`'s own cascade goes out of its way to skip it.
      workspaceName: workspace.name,
      showRemoteCommand: !workspace.plainWorktree,
      // A remote workspace refuses the app-wide default (`sessions.ts`), so the empty field there
      // falls back to plain `claude` and the sheet has to say so.
      claudePlaceholder: workspace.remoteCommand === null ? this.defaultClaudeCommand : DEFAULT_CLAUDE_COMMAND,
      onCommit: (values) => {
        this.mutate({
          op: 'setWorkspaceSettings',
          id: workspace.id,
          settings: {
            claudeCommand: resolvedField(values.claudeCommand),
            remoteCommand: resolvedField(values.remoteCommand),
            ghCommand: resolvedField(values.ghCommand),
            browserURL: resolvedField(values.browserURL),
            archiveCommand: resolvedField(values.archiveCommand),
            autoPullOnActivate: values.autoPullOnActivate,
            issuesEnabled: values.issuesEnabled,
            issueSource: values.issueSource,
            fizzyBoardID: resolvedField(values.fizzyBoardID),
            pullRequestsFilter: values.pullRequestsFilter,
          },
        })
        // The settings save path also carries the command list — no new mutation or IPC
        // channel, just the existing `setCommands` fired alongside `setWorkspaceSettings` so one
        // Done commits both. `configQueue` (`configStore.ts`) serializes the two writes.
        this.mutate({ op: 'setCommands', id: workspace.id, commands: [...values.commands] })
      },
    })
  }

  private promptNewGroup(workspace: Workspace): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openNamePrompt({
      initial: '',
      placeholder: 'Group name',
      onCommit: (value) => {
        // No uniqueness check: an existing name joins that group, which is all a group is.
        const group = normalizedGroup(value)
        if (group === null) return
        this.mutate({ op: 'setGroup', id: workspace.id, group })
      },
    })
  }

  private promptRename(workspace: Workspace): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openNamePrompt({
      initial: workspace.name,
      placeholder: 'Workspace name',
      onCommit: (value) => {
        const name = value.trim()
        if (name === '' || name === workspace.name) return
        this.mutate({ op: 'rename', id: workspace.id, name })
      },
    })
  }

  /** One call: main confirms and removes, so no worktree can join the cascade while the prompt is open. */
  private async removeWorkspace(workspace: Workspace): Promise<void> {
    try {
      const outcome = await window.steward.workspaces.remove(workspace.id)
      if (outcome.outcome === 'failed') this.setBanner(outcome.error)
    } catch (error) {
      this.setBanner(error instanceof Error ? error.message : String(error))
    }
  }

  dispose(): void {
    this.disposed = true
    this.setDropLine(null)
    this.closeCurrentOverlay()
    this.disposeWorktreeAlertOverlay?.()
    this.disposeWorktreeAlertOverlay = null
    this.worktreeAlertEl?.remove()
    this.worktreeAlertEl = null
    this.disposeDirtyArchiveOverlay?.()
    this.disposeDirtyArchiveOverlay = null
    this.dirtyArchiveAlertEl?.remove()
    this.dirtyArchiveAlertEl = null
    this.closeUnparkAlert?.()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.hoverSheets.dispose()
    this.branchStore.dispose()
    this.pullRequests.dispose()
    this.ciPolls.dispose()
    this.viewerLogins.dispose()
    disposeRows(this.rows)
    this.rows.clear()
    this.el.remove()
  }
}
