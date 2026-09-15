import { copyToClipboard } from './clipboard.ts'
import { h, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import type { GitRepoIDStore } from './gitRepoIDs.ts'
import { openNamePrompt } from './namePrompt.ts'
import { openSettingsPrompt } from './settingsPrompt.ts'
import {
  groupMenuEntries,
  workspaceMenuEntries,
  workStatusMenuEntries,
  worktreeMenuEntries,
  type RowMenuActions,
} from './sidebarMenus.ts'
import { groupHeaderRow, workspaceRow, worktreeRow } from './sidebarRows.ts'
import { disposeRows, reconcileRows, type RowEntry } from './rowReconcile.ts'
import { BranchStore } from './worktreeBranches.ts'
import { insertionIndex, resolveDrop } from '../shared/sidebarDrop.ts'
import { buildSidebarItems, selectableRowIDs, type SidebarItem } from '../shared/sidebarItems.ts'
import { names, togglingCollapse } from '../shared/grouping.ts'
import { neighbor, type Direction } from '../shared/navigation.ts'
import type { TerminalState } from '../shared/session.ts'
import { nameStyle } from '../shared/status.ts'
import { EMPTY_BRANCH_MAP, type BranchMap } from '../shared/worktreeBranches.ts'
import {
  autoPullsOnActivate,
  commandList,
  isArchived,
  normalizedGroup,
  rootWorkspaces,
  type WorkStatus,
  type Workspace,
} from '../shared/workspace.ts'
import type { Mutation } from '../shared/workspaceMutate.ts'

/** Trim, blank→null — the settings prompt's own resolve, ahead of `setWorkspaceSettings`'s
 * identical one (survey-settings §6 item 6; not a divergence, P5-R28's ledger note on task 7). */
function resolvedField(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

const EMPTY_SET: ReadonlySet<string> = new Set()

const REIMPORT_HINT = 'Fix ~/.config/stewardx/workspaces.json, or use File ▸ Re-import from Steward.'

export class SidebarView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private bannerEl: HTMLElement | null = null
  private workspaces: Workspace[] = []
  private gitRepoIDs: ReadonlySet<string> = EMPTY_SET
  /** Owned outright, unlike `gitRepoIDs`: nothing else in the renderer reads a worktree's branch yet. */
  private readonly branchStore = new BranchStore()
  private branches: BranchMap = EMPTY_BRANCH_MAP
  private collapsedGroups: ReadonlySet<string> = EMPTY_SET
  private runningWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private attentionWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private selection: string | null = null
  private items: SidebarItem[] = []
  private rows = new Map<string, RowEntry>()
  private readonly disposers: Array<() => void> = []
  private disposed = false
  /** Whether the last read parsed. Every mutating menu item is absent while it did not (P5-R19). */
  private canMutate = true
  private showActiveOnly = false
  /** The workspace being dragged. An id, not an index: `config:changed` can rebuild `items`
   * mid-gesture, and a stored index would then name a different row. */
  private dragID: string | null = null
  private dropLineEl: HTMLElement | null = null
  /** Only the newest `load()` may render: two `config:changed` events in a row start two, and the
   * first can resolve last (Task 4 review). */
  private loadGeneration = 0
  private closeOverlay: (() => void) | null = null
  readonly ready: Promise<void>
  /** Resolves once the shared store's first read has landed and this sidebar has picked it up. */
  readonly gitRepoIDsReady: Promise<void>

  constructor(
    private readonly onSelect: (workspace: Workspace | null) => void,
    gitRepos: GitRepoIDStore,
  ) {
    this.listEl = h('div', {
      class: 'sidebar-list',
      onDragstart: (event: Event) => this.onDragStart(event),
      onDragover: (event: Event) => this.onDragOver(event),
      onDrop: (event: Event) => this.onDrop(event),
      onDragend: () => {
        this.dragID = null
        this.setDropLine(null)
      },
      onDragleave: (event: Event) => this.onDragLeave(event),
    })
    this.el = h('div', { class: 'sidebar' }, this.listEl)
    this.gitRepoIDs = gitRepos.ids
    this.disposers.push(
      window.stewardx.menu.on('menu:selectPrevious', () => this.step('previous')),
      window.stewardx.menu.on('menu:selectNext', () => this.step('next')),
      window.stewardx.terminals.onState(this.onTerminalState),
      window.stewardx.workspaces.onChanged(() => void this.load()),
      window.stewardx.workspaces.onSelect((id) => void this.selectFromMain(id)),
      gitRepos.subscribe((ids) => {
        this.gitRepoIDs = ids
        this.rebuild()
      }),
      this.branchStore.subscribe((branches) => {
        this.branches = branches
        this.rebuild()
      }),
    )
    this.ready = this.load()
    this.gitRepoIDsReady = gitRepos.ready.then(() => {
      if (this.disposed) return
      this.gitRepoIDs = gitRepos.ids
      this.rebuild()
    })
    void this.branchStore.ready.then(() => {
      if (this.disposed) return
      this.branches = this.branchStore.branches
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
    this.runningWorkspaceIDs = new Set(state.running)
    this.attentionWorkspaceIDs = new Set(state.attention)
    this.rebuild()
  }

  async load(): Promise<void> {
    const generation = (this.loadGeneration += 1)
    try {
      const [workspacesResult, collapsedGroups] = await Promise.all([
        window.stewardx.workspaces.read(),
        window.stewardx.uiState.collapsedGroups(),
      ])
      if (generation !== this.loadGeneration) return
      this.collapsedGroups = new Set(collapsedGroups)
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
    this.bannerEl = h(
      'div',
      { class: 'sidebar-banner' },
      h('i', { class: 'codicon codicon-warning' }),
      h('span', {}, message),
      hint ? h('span', { class: 'sidebar-banner__hint' }, REIMPORT_HINT) : null,
    )
    this.el.insertBefore(this.bannerEl, this.listEl)
  }

  private select(id: string): void {
    this.selection = id
    this.rebuild()
    this.onSelect(this.workspaces.find((workspace) => workspace.id === id) ?? null)
  }

  private toggleGroup(name: string): void {
    const existing = names(rootWorkspaces(this.workspaces))
    const updated = togglingCollapse(name, [...this.collapsedGroups], existing)
    this.collapsedGroups = new Set(updated)
    window.stewardx.uiState.setCollapsedGroups(updated).catch((error: unknown) => {
      console.warn('Failed to save collapsed groups', error)
    })
    this.rebuild()
  }

  /** Every input `buildRow` reads. A row whose key is unchanged renders identically. */
  private rowKey(item: SidebarItem): string {
    if (item.kind === 'group') {
      return JSON.stringify(['group', item.name, item.count, item.needsAttention, this.collapsedGroups.has(item.name)])
    }
    const parts = [
      item.kind,
      item.workspace.name,
      item.workspace.path,
      item.workspace.displayPath,
      item.workspace.plainWorktree,
      item.id === this.selection,
      nameStyle(item.id, this.runningWorkspaceIDs, this.attentionWorkspaceIDs),
      this.gitRepoIDs.has(item.id),
      this.canDrag(),
      this.branches[item.id] ?? null,
    ]
    return JSON.stringify(parts)
  }

  private buildRow(item: SidebarItem): View {
    if (item.kind === 'group') {
      return groupHeaderRow(item, {
        collapsed: this.collapsedGroups.has(item.name),
        needsAttention: item.needsAttention,
        onToggle: () => this.toggleGroup(item.name),
      })
    }
    const selected = item.id === this.selection
    const style = nameStyle(item.id, this.runningWorkspaceIDs, this.attentionWorkspaceIDs)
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
        })
      : worktreeRow(item, { selected, style, onSelect, onContextMenu, branch: this.branches[item.id] ?? null })
  }

  /**
   * A keyed reconcile, not a rebuild: this now runs on every BEL and every process exit, and
   * recreating each row would destroy the click target under the pointer mid-click.
   */
  private rebuild(): void {
    if (this.disposed) return
    const items = buildSidebarItems({
      workspaces: this.workspaces,
      selection: this.selection,
      showActiveOnly: this.showActiveOnly,
      runningWorkspaceIDs: this.runningWorkspaceIDs,
      attentionWorkspaceIDs: this.attentionWorkspaceIDs,
      collapsedGroups: this.collapsedGroups,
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
  }

  /**
   * The active-only filter, which nothing toggles yet — Steward's own button is a later task. It
   * lives here rather than as a `rebuild()` constant because reordering has to be refused while it
   * is on (P5-R24).
   */
  setShowActiveOnly(on: boolean): void {
    this.showActiveOnly = on
    this.rebuild()
  }

  /**
   * P5-R24: a drop resolved against a filtered list anchors to rows that are not all rendered, and
   * a list that would not parse cannot be written at all. Steward refuses the gesture outright in
   * both cases rather than trying to correct the result.
   */
  private canDrag(): boolean {
    return this.canMutate && !this.showActiveOnly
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
    if (!this.canDrag() || row === null || this.items[row.index]?.kind !== 'workspace') {
      event.preventDefault()
      return
    }
    this.dragID = this.items[row.index]!.id
    // Read off the event rather than through `instanceof DragEvent`, which happy-dom does not define.
    const transfer = (event as DragEvent).dataTransfer
    if (transfer) {
      transfer.effectAllowed = 'move'
      transfer.setData('text/plain', this.dragID)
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
    const from = this.dragIndex()
    if (from === null) return
    const to = this.insertionFor(event)
    if (to === null) return
    // Without this the drop event never fires: the default is "reject".
    event.preventDefault()
    const transfer = (event as DragEvent).dataTransfer
    if (transfer) transfer.dropEffect = 'move'
    this.setDropLine(resolveDrop(this.items, [from], to) === null ? null : to)
  }

  private onDragLeave(event: Event): void {
    if (event.target === this.listEl) this.setDropLine(null)
  }

  private onDrop(event: Event): void {
    const from = this.dragIndex()
    this.dragID = null
    this.setDropLine(null)
    if (from === null) return
    const to = this.insertionFor(event)
    if (to === null) return
    event.preventDefault()
    const move = resolveDrop(this.items, [from], to)
    if (move === null) return
    this.mutate({ op: 'moveRoots', ids: [...move.ids], beforeID: move.before, group: move.group })
  }

  /** One line, drawn on the row the block would land in front of — or under the last row, appending. */
  private setDropLine(to: number | null): void {
    this.dropLineEl?.classList.remove('sidebar-row--drop-above', 'sidebar-row--drop-below')
    this.dropLineEl = null
    if (to === null) return
    const above = to < this.listEl.children.length
    const el = this.listEl.children[above ? to : this.listEl.children.length - 1]
    if (!(el instanceof HTMLElement)) return
    el.classList.add(above ? 'sidebar-row--drop-above' : 'sidebar-row--drop-below')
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
    void window.stewardx.workspaces
      .mutate(mutation)
      .then((outcome) => {
        // A refused mutation is a no-op the UI already prevents (an unchanged name, a blank
        // group); a failed one is a write that did not land, which the user has to be told about.
        if (outcome.outcome === 'failed') this.setBanner(outcome.error)
      })
      .catch((error: unknown) => this.setBanner(error instanceof Error ? error.message : String(error)))
  }

  private closeCurrentOverlay(): void {
    this.closeOverlay?.()
    this.closeOverlay = null
  }

  private openRowMenu(id: string, event: MouseEvent): void {
    const workspace = this.workspaces.find((candidate) => candidate.id === id)
    if (workspace === undefined) return
    this.closeCurrentOverlay()
    const isRoot = rootWorkspaces(this.workspaces).some((root) => root.id === id)
    const isGitRepo = this.gitRepoIDs.has(id)
    const entries = isRoot
      ? workspaceMenuEntries(this.rowActions(workspace), this.canMutate, isGitRepo)
      : worktreeMenuEntries(this.rowActions(workspace), this.canMutate, isGitRepo)
    this.closeOverlay = openContextMenu(event, entries)
  }

  private rowActions(workspace: Workspace): RowMenuActions {
    return {
      rename: (event) => this.promptRename(workspace, event),
      openGroupMenu: (event) => this.openGroupMenu(workspace, event),
      openWorkStatusMenu: (event) => this.openWorkStatusMenu(workspace, event),
      openSettings: (event) => this.openSettings(workspace, event),
      copyPath: () => copyToClipboard(workspace.path),
      reveal: () => window.stewardx.files.reveal(workspace.id, workspace.path),
      remove: () => void this.confirmRemove(workspace),
      archive: () => this.mutate({ op: 'archive', id: workspace.id }),
      openOnGitHub: () => window.stewardx.external.openOnGitHub(workspace.id),
      openInVSCode: () => window.stewardx.external.openInVSCode(workspace.id),
      openInITerm: () => window.stewardx.external.openInITerm(workspace.id),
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
        (promptEvent) => this.promptNewGroup(workspace, promptEvent),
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

  /** File ▸ Workspace Settings…: the selected row's own settings prompt, centered rather than
   * anchored to a click — the menu item carries no position to anchor it to. */
  openSettingsForSelected(): void {
    const workspace = this.workspaces.find((candidate) => candidate.id === this.selection)
    if (workspace === undefined) return
    const center = { clientX: window.innerWidth / 2, clientY: window.innerHeight / 2 }
    this.openSettingsForWorkspace(workspace, new MouseEvent('contextmenu', center))
  }

  /** The command bar's "+" (task 10b): the same settings prompt a row's own Settings… menu item
   * and File ▸ Workspace Settings… open, positioned at `event` instead of a row's click or the
   * window center. */
  openSettingsForWorkspace(workspace: Workspace, event: MouseEvent): void {
    this.openSettings(workspace, event)
  }

  /** The command bar's "+" is disabled while this is false (task 10b) — the same read `canMutate`
   * already answers for every mutating sidebar affordance (P5-R10/P5-R19). */
  get canMutateNow(): boolean {
    return this.canMutate
  }

  private openSettings(workspace: Workspace, event: MouseEvent): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openSettingsPrompt(event, {
      initial: {
        claudeCommand: workspace.claudeCommand ?? '',
        remoteCommand: workspace.remoteCommand ?? '',
        autoPullOnActivate: autoPullsOnActivate(workspace),
        commands: commandList(workspace),
      },
      // A plain worktree shares its parent's folder and depends on Claude session pinning, which a
      // remote prefix breaks — the sheet must not offer a way to set one by hand when
      // `setWorkspaceSettings`'s own cascade goes out of its way to skip it.
      showRemoteCommand: !workspace.plainWorktree,
      onCommit: (values) => {
        this.mutate({
          op: 'setWorkspaceSettings',
          id: workspace.id,
          settings: {
            claudeCommand: resolvedField(values.claudeCommand),
            remoteCommand: resolvedField(values.remoteCommand),
            autoPullOnActivate: values.autoPullOnActivate,
          },
        })
        // Task 10a: the settings save path also carries the command list — no new mutation or IPC
        // channel, just the existing `setCommands` fired alongside `setWorkspaceSettings` so one
        // Done commits both. `configQueue` (`configStore.ts`) serializes the two writes.
        this.mutate({ op: 'setCommands', id: workspace.id, commands: [...values.commands] })
      },
    })
  }

  private promptNewGroup(workspace: Workspace, event: MouseEvent): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openNamePrompt(event, {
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

  private promptRename(workspace: Workspace, event: MouseEvent): void {
    this.closeCurrentOverlay()
    this.closeOverlay = openNamePrompt(event, {
      initial: workspace.name,
      placeholder: 'Workspace name',
      onCommit: (value) => {
        const name = value.trim()
        if (name === '' || name === workspace.name) return
        this.mutate({ op: 'rename', id: workspace.id, name })
      },
    })
  }

  private async confirmRemove(workspace: Workspace): Promise<void> {
    if (!(await window.stewardx.workspaces.confirmRemove(workspace.id))) return
    this.mutate({ op: 'remove', ids: [workspace.id] })
  }

  dispose(): void {
    this.disposed = true
    this.setDropLine(null)
    this.closeCurrentOverlay()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.branchStore.dispose()
    disposeRows(this.rows)
    this.rows.clear()
    this.el.remove()
  }
}
