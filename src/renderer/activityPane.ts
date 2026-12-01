import { h, onEnterOrSpace, type View } from './dom.ts'
import type { ActivityLogFile } from '../shared/activityLog.ts'
import type { Workspace } from '../shared/workspace.ts'

/**
 * The Activity pane (port of `ActivityPane.swift`, f-242): the workspace's log file of every git
 * and CLI command Steward ran on its behalf (`main/activityLog.ts`), shown as plain selectable
 * text with the newest run at the bottom, and the file's path above it. Sits at the bottom of the
 * middle (file viewer) column on every workspace, collapsed by default.
 *
 * There's no live push on every recorded command: the pane re-reads the file only when there's a
 * reason to look — switching workspace while expanded, expanding, and the app's return to the
 * foreground (`window.steward.activity.onRefresh`).
 */
export class ActivityPaneView implements View {
  readonly el: HTMLElement
  private readonly headerChevronEl: HTMLElement
  private readonly headerEl: HTMLElement
  private readonly contentEl: HTMLElement
  private workspaceID: string | null = null
  private expanded = false
  private log: ActivityLogFile | null = null
  /** Bumped on every read start, so only the read that started last may write `log`. */
  private readSeq = 0
  private readonly disposers: Array<() => void> = []
  private disposed = false

  constructor() {
    this.headerChevronEl = h('i', { class: 'codicon codicon-chevron-right activity-pane__chevron', 'aria-hidden': 'true' })
    this.headerEl = h(
      'div',
      {
        class: 'activity-pane__header',
        role: 'button',
        tabindex: 0,
        'aria-expanded': 'false',
        onClick: () => this.toggle(),
        onKeydown: onEnterOrSpace(() => this.toggle()),
      },
      this.headerChevronEl,
      h('span', { class: 'activity-pane__title' }, 'Activity'),
    )
    this.contentEl = h('div', { class: 'activity-pane__content', role: 'region', 'aria-label': 'Activity log', hidden: true })
    this.el = h('div', { class: 'activity-pane' }, this.headerEl, this.contentEl)
    this.disposers.push(
      window.steward.activity.onRefresh(() => {
        if (this.expanded && this.workspaceID !== null) this.startRead(this.workspaceID)
      }),
    )
  }

  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    if (id === this.workspaceID) return
    this.workspaceID = id
    this.log = null
    this.readSeq += 1
    if (id !== null && this.expanded) this.startRead(id)
    this.render()
  }

  dispose(): void {
    this.disposed = true
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.el.remove()
  }

  private toggle(): void {
    this.expanded = !this.expanded
    if (this.expanded && this.workspaceID !== null) this.startRead(this.workspaceID)
    this.render()
  }

  private startRead(id: string): void {
    this.readSeq += 1
    const seq = this.readSeq
    window.steward.activity
      .log(id)
      .then((log) => {
        if (this.disposed || seq !== this.readSeq || id !== this.workspaceID) return
        // An unchanged file is left alone, so a selection the reader is making survives a refresh.
        if (log !== null && this.log !== null && log.path === this.log.path && log.text === this.log.text) return
        this.log = log
        this.render()
      })
      .catch(() => {
        // Left exactly as it was — nothing trustworthy landed to show instead.
      })
  }

  private render(): void {
    this.headerEl.setAttribute('aria-expanded', String(this.expanded))
    this.headerEl.title = this.expanded ? 'Collapse Activity' : 'Expand Activity'
    this.headerChevronEl.className = `codicon codicon-chevron-${this.expanded ? 'down' : 'right'} activity-pane__chevron`
    this.contentEl.hidden = !this.expanded
    if (!this.expanded) return

    if (this.log === null) {
      this.contentEl.replaceChildren()
      return
    }
    const atBottom = this.contentEl.scrollTop + this.contentEl.clientHeight >= this.contentEl.scrollHeight - 4
    this.contentEl.replaceChildren(
      h('div', { class: 'activity-pane__path', role: 'note', 'aria-label': 'Log file' }, this.log.path),
      this.log.text.length === 0
        ? h('div', { class: 'activity-pane__empty' }, 'Nothing run yet.')
        : h('pre', { class: 'activity-pane__log' }, this.log.text),
    )
    if (atBottom) this.contentEl.scrollTop = this.contentEl.scrollHeight
  }
}
