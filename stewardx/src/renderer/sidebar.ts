import { h, type View } from './dom.ts'
import type { GitRepoIDStore } from './gitRepoIDs.ts'
import { groupHeaderRow, workspaceRow, worktreeRow } from './sidebarRows.ts'
import { buildSidebarItems, selectableRowIDs, type SidebarItem } from '../shared/sidebarItems.ts'
import { names, togglingCollapse } from '../shared/grouping.ts'
import { neighbor, type Direction } from '../shared/navigation.ts'
import type { TerminalState } from '../shared/session.ts'
import { nameStyle } from '../shared/status.ts'
import { rootWorkspaces, type Workspace } from '../shared/workspace.ts'

const EMPTY_SET: ReadonlySet<string> = new Set()

const REIMPORT_HINT = 'Fix ~/.config/stewardx/workspaces.json, or use File ▸ Re-import from Steward.'

interface Row {
  /** Everything the row was rendered from. Unchanged key, reused element. */
  readonly key: string
  readonly view: View
}

export class SidebarView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private bannerEl: HTMLElement | null = null
  private workspaces: Workspace[] = []
  private gitRepoIDs: ReadonlySet<string> = EMPTY_SET
  private collapsedGroups: ReadonlySet<string> = EMPTY_SET
  private runningWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private attentionWorkspaceIDs: ReadonlySet<string> = EMPTY_SET
  private selection: string | null = null
  private items: SidebarItem[] = []
  private rows = new Map<string, Row>()
  private readonly disposers: Array<() => void> = []
  private disposed = false
  readonly ready: Promise<void>
  /** Resolves once the shared store's first read has landed and this sidebar has picked it up. */
  readonly gitRepoIDsReady: Promise<void>

  constructor(
    private readonly onSelect: (workspace: Workspace | null) => void,
    gitRepos: GitRepoIDStore,
  ) {
    this.listEl = h('div', { class: 'sidebar-list' })
    this.el = h('div', { class: 'sidebar' }, this.listEl)
    this.gitRepoIDs = gitRepos.ids
    this.disposers.push(
      window.stewardx.menu.on('menu:selectPrevious', () => this.step('previous')),
      window.stewardx.menu.on('menu:selectNext', () => this.step('next')),
      window.stewardx.terminals.onState(this.onTerminalState),
      window.stewardx.workspaces.onChanged(() => void this.load()),
      gitRepos.subscribe((ids) => {
        this.gitRepoIDs = ids
        this.rebuild()
      }),
    )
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
    this.runningWorkspaceIDs = new Set(state.running)
    this.attentionWorkspaceIDs = new Set(state.attention)
    this.rebuild()
  }

  async load(): Promise<void> {
    try {
      const [workspacesResult, collapsedGroups] = await Promise.all([
        window.stewardx.workspaces.read(),
        window.stewardx.uiState.collapsedGroups(),
      ])
      this.collapsedGroups = new Set(collapsedGroups)
      if (workspacesResult.ok) {
        this.workspaces = workspacesResult.workspaces
        this.setBanner(null)
      } else {
        this.setBanner(workspacesResult.error, true)
      }
    } catch (error) {
      this.setBanner(error instanceof Error ? error.message : String(error))
    }
    this.rebuild()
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
    return item.kind === 'workspace'
      ? workspaceRow(item, { selected, style, onSelect, isGitRepo: this.gitRepoIDs.has(item.id) })
      : worktreeRow(item, { selected, style, onSelect })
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
      showActiveOnly: false,
      runningWorkspaceIDs: this.runningWorkspaceIDs,
      attentionWorkspaceIDs: this.attentionWorkspaceIDs,
      collapsedGroups: this.collapsedGroups,
    })
    this.items = items

    const previous = this.rows
    const next = new Map<string, Row>()
    for (const item of items) {
      const key = this.rowKey(item)
      const existing = previous.get(item.id)
      if (existing !== undefined && existing.key === key) next.set(item.id, existing)
      else next.set(item.id, { key, view: this.buildRow(item) })
    }
    for (const [id, row] of previous) {
      if (next.get(id) !== row) row.view.dispose()
    }

    let index = 0
    for (const row of next.values()) {
      if (this.listEl.children[index] !== row.view.el) {
        this.listEl.insertBefore(row.view.el, this.listEl.children[index] ?? null)
      }
      index += 1
    }
    this.rows = next
  }

  dispose(): void {
    this.disposed = true
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    for (const row of this.rows.values()) row.view.dispose()
    this.rows.clear()
    this.el.remove()
  }
}
