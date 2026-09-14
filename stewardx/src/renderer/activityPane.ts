import { h, onlyMouse, type View } from './dom.ts'
import type { ActivityEntry, ActivityOutcome } from '../shared/activityLog.ts'
import { isFailure } from '../shared/activityLog.ts'
import type { Workspace } from '../shared/workspace.ts'

function onEnterOrSpace(handler: () => void): (event: Event) => void {
  return (event) => {
    if (!(event instanceof KeyboardEvent)) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    handler()
  }
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : `${value}`
}

/** Local wall-clock `HH:MM:SS` (`ActivityRow`'s `.dateTime.hour().minute().second()`). */
export function timeLabel(startedAt: number): string {
  const at = new Date(startedAt)
  return `${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}`
}

/** Sub-second runs read better in milliseconds than as "0.0s" (`ActivityRow.durationLabel`). */
export function durationLabel(durationMs: number): string {
  return durationMs < 1000 ? `${Math.round(durationMs)}ms` : `${(durationMs / 1000).toFixed(1)}s`
}

/** The exit status, shown only when it says something a clean run doesn't (`ActivityRow.statusLabel`). */
export function statusLabel(outcome: ActivityOutcome): string {
  switch (outcome.type) {
    case 'exited':
      return outcome.code === 0 ? '' : `exit ${outcome.code}`
    case 'launchFailed':
      return 'launch failed'
    case 'timedOut':
      return 'timed out'
  }
}

/**
 * The Activity pane (task 11, port of `ActivityPane.swift`, f-242): a read-only, newest-first list
 * of the git commands `runGit` ran on this workspace's behalf. Sits at the bottom of the middle
 * (file viewer) column on every workspace, collapsed by default — the collapsed header
 * deliberately shows no count, since a badge would mean re-fetching the log for a number nobody is
 * reading.
 *
 * Unlike `ChangedFilesView`, there's no live push on every recorded command: the in-memory log
 * never goes stale on its own, so the pane re-fetches only when there's a reason to look —
 * switching workspace while expanded, expanding, and the app's return to the foreground
 * (`window.stewardx.activity.onRefresh`, survey §3) — rather than on every command recorded
 * anywhere in the app.
 */
export class ActivityPaneView implements View {
  readonly el: HTMLElement
  private readonly headerChevronEl: HTMLElement
  private readonly headerEl: HTMLElement
  private readonly contentEl: HTMLElement
  private workspaceID: string | null = null
  private expanded = false
  private entries: readonly ActivityEntry[] = []
  private loaded = false
  private readonly openRows = new Set<string>()
  /** Bumped on every read start, so only the read that started last may write `entries`. */
  private readSeq = 0
  private readonly disposers: Array<() => void> = []
  private disposed = false

  constructor() {
    this.headerChevronEl = h('i', { class: 'codicon codicon-chevron-right activity-pane__chevron' })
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
    this.contentEl = h('div', { class: 'activity-pane__content', hidden: true })
    this.el = h('div', { class: 'activity-pane' }, this.headerEl, this.contentEl)
    this.disposers.push(
      window.stewardx.activity.onRefresh(() => {
        if (this.expanded && this.workspaceID !== null) this.startRead(this.workspaceID)
      }),
    )
  }

  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    if (id === this.workspaceID) return
    this.workspaceID = id
    this.loaded = false
    this.entries = []
    this.openRows.clear()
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
    if (this.expanded && this.workspaceID !== null && !this.loaded) this.startRead(this.workspaceID)
    this.render()
  }

  private startRead(id: string): void {
    this.readSeq += 1
    const seq = this.readSeq
    window.stewardx.activity
      .entries(id)
      .then((entries) => {
        if (this.disposed || seq !== this.readSeq || id !== this.workspaceID) return
        this.entries = entries
        this.loaded = true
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

    if (this.entries.length === 0) {
      this.contentEl.replaceChildren(h('div', { class: 'activity-pane__empty' }, 'Nothing run yet.'))
      return
    }
    this.contentEl.replaceChildren(...this.entries.map((entry) => this.row(entry)))
  }

  private row(entry: ActivityEntry): HTMLElement {
    const open = this.openRows.has(entry.id)
    const iconClass = isFailure(entry.outcome) ? 'codicon-error activity-pane__icon--failure' : 'codicon-check activity-pane__icon--ok'
    const status = statusLabel(entry.outcome)
    const labelEl = h(
      'div',
      {
        class: 'activity-row__label',
        role: 'button',
        tabindex: 0,
        title: entry.command,
        onClick: () => this.toggleRow(entry.id),
        onKeydown: onEnterOrSpace(() => this.toggleRow(entry.id)),
      },
      h('i', { class: `codicon ${iconClass} activity-row__icon` }),
      h('span', { class: 'activity-row__command' }, entry.command),
      h('span', { class: 'activity-row__spacer' }),
      status.length > 0 ? h('span', { class: 'activity-row__status' }, status) : null,
      h('span', { class: 'activity-row__duration' }, durationLabel(entry.durationMs)),
      h('span', { class: 'activity-row__time' }, timeLabel(entry.startedAt)),
    )
    const children: HTMLElement[] = [labelEl]
    if (open) {
      children.push(
        h(
          'pre',
          { class: `activity-row__output${entry.output.length === 0 ? ' activity-row__output--empty' : ''}` },
          entry.output.length === 0 ? 'No output.' : entry.output,
        ),
      )
    }
    return h('div', { class: `activity-row${isFailure(entry.outcome) ? ' activity-row--failure' : ''}` }, ...children)
  }

  private toggleRow(id: string): void {
    if (this.openRows.has(id)) this.openRows.delete(id)
    else this.openRows.add(id)
    this.render()
  }
}
