import { h, type View } from './dom.ts'
import { groupHeaderRow, workspaceRow, worktreeRow } from './sidebarRows.ts'
import { buildSidebarItems, selectableRowIDs, type SidebarItem } from '../shared/sidebarItems.ts'
import { names, togglingCollapse } from '../shared/grouping.ts'
import { neighbor, type Direction } from '../shared/navigation.ts'
import { nameStyle } from '../shared/status.ts'
import { rootWorkspaces, type Workspace } from '../shared/workspace.ts'

const EMPTY_SET: ReadonlySet<string> = new Set()

function isEditableTarget(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')
}

export class SidebarView implements View {
  readonly el: HTMLElement
  private readonly listEl: HTMLElement
  private bannerEl: HTMLElement | null = null
  private workspaces: Workspace[] = []
  private gitRepoIDs: ReadonlySet<string> = EMPTY_SET
  private collapsedGroups: ReadonlySet<string> = EMPTY_SET
  private selection: string | null = null
  private rows: View[] = []
  private items: SidebarItem[] = []
  private readonly rowEls = new Map<string, HTMLElement>()
  private readonly disposers: Array<() => void> = []
  private disposed = false
  readonly ready: Promise<void>
  gitRepoIDsReady: Promise<void> = Promise.resolve()

  constructor(private readonly onSelect: (workspace: Workspace | null) => void) {
    this.listEl = h('div', { class: 'sidebar-list' })
    this.el = h('div', { class: 'sidebar' }, this.listEl)
    window.addEventListener('keydown', this.onKeyDown)
    this.disposers.push(() => window.removeEventListener('keydown', this.onKeyDown))
    this.ready = this.load()
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (!event.ctrlKey || !event.metaKey) return
    if (isEditableTarget(event.target)) return
    const direction: Direction | null = event.key === '[' ? 'previous' : event.key === ']' ? 'next' : null
    if (direction === null) return
    const target = neighbor(this.selection, selectableRowIDs(this.items), direction)
    if (target === null) return
    event.preventDefault()
    this.select(target)
    this.rowEls.get(target)?.scrollIntoView({ block: 'nearest' })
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
        this.setBanner(workspacesResult.error)
      }
    } catch (error) {
      this.setBanner(error instanceof Error ? error.message : String(error))
    }
    this.rebuild()
    this.gitRepoIDsReady = this.loadGitRepoIDs()
  }

  private async loadGitRepoIDs(): Promise<void> {
    let gitRepoIDs: string[]
    try {
      gitRepoIDs = await window.stewardx.workspaces.gitRepos()
    } catch {
      return
    }
    if (this.disposed) return
    this.gitRepoIDs = new Set(gitRepoIDs)
    this.rebuild()
  }

  private setBanner(message: string | null): void {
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

  private buildRow(item: SidebarItem): View {
    if (item.kind === 'group') {
      return groupHeaderRow(item, {
        collapsed: this.collapsedGroups.has(item.name),
        needsAttention: item.needsAttention,
        onToggle: () => this.toggleGroup(item.name),
      })
    }
    const selected = item.id === this.selection
    const style = nameStyle(item.id, EMPTY_SET, EMPTY_SET)
    const onSelect = () => this.select(item.id)
    return item.kind === 'workspace'
      ? workspaceRow(item, { selected, style, onSelect, isGitRepo: this.gitRepoIDs.has(item.id) })
      : worktreeRow(item, { selected, style, onSelect })
  }

  private rebuild(): void {
    if (this.disposed) return
    for (const row of this.rows) row.dispose()
    const items = buildSidebarItems({
      workspaces: this.workspaces,
      selection: this.selection,
      showActiveOnly: false,
      runningWorkspaceIDs: EMPTY_SET,
      attentionWorkspaceIDs: EMPTY_SET,
      collapsedGroups: this.collapsedGroups,
    })
    this.items = items
    this.rowEls.clear()
    this.rows = items.map((item) => {
      const row = this.buildRow(item)
      this.rowEls.set(item.id, row.el)
      this.listEl.append(row.el)
      return row
    })
  }

  dispose(): void {
    this.disposed = true
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    for (const row of this.rows) row.dispose()
    this.rows = []
    this.el.remove()
  }
}
