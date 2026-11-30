import { h, onEnterOrSpace, onlyMouse, type View } from './dom.ts'
import { CommitHistory } from './commitHistory.ts'
import { openContextMenu, type MenuItem } from './fileTreeMenu.ts'
import { alertElement, type AlertSpec } from './viewerAlerts.ts'
import { BADGE_CLASS, BADGE_LETTER, secondaryLine } from './changedFileRow.ts'
import {
  absolutePath,
  displayName,
  isDiffViewable,
  isOpenable,
  paneState,
  type GitBranchStatus,
  type GitFileStatus,
  type WorkspaceGitStatus,
} from '../shared/gitStatus.ts'
import type { DiffSide } from '../shared/gitDiff.ts'
import type { GitNetworkOutcome, GitWriteOutcome } from '../shared/gitNetwork.ts'
import type { WatchSignal } from '../shared/fileSystem.ts'
import type { Workspace } from '../shared/workspace.ts'

/** Every read after the first for a workspace is debounced; a burst of `files:changed` collapses into one. */
export const DEBOUNCE_MS = 150

export interface ChangedFilesOptions {
  /** The renderer names a path and a side; the main process's diff opener is wired to this. */
  readonly onOpenDiff: (path: string, side: DiffSide) => void
  /** A file of a listed commit: the viewer opens that commit's diff of it. */
  readonly onOpenCommitDiff: (commit: string, path: string) => void
  /** "Open Source" — not a git call, opens the row's own file in the viewer. */
  readonly onOpenSource: (path: string) => void
}

/** The "Operation Failed" alert every failed stage/unstage/discard surfaces, carrying git's own message verbatim. */
function failureAlert(message: string, acknowledge: () => void): AlertSpec {
  return { title: 'Operation Failed', message, buttons: [{ label: 'OK', kind: 'cancel', run: acknowledge }] }
}

/**
 * The branch header's label (`ChangedFilesView.swift:285-286`). `null` only for `.unknown` — the
 * caller draws no header row at all in that case, so a failed/unreadable status never masquerades
 * as a branch.
 */
function branchLabel(status: GitBranchStatus): string | null {
  switch (status.type) {
    case 'named':
      return status.name
    case 'detached':
      return 'detached HEAD'
    case 'unknown':
      return null
  }
}

/**
 * The header's `.help()` tooltip, verbatim (`ChangedFilesView.swift:263-277`): ahead has a
 * singular/plural form, behind's "N to pull" doesn't branch on count.
 */
function branchTooltip(name: string, ahead: number, behind: number): string {
  const parts: string[] = []
  if (ahead > 0) parts.push(`${ahead} un-pushed commit${ahead === 1 ? '' : 's'}`)
  if (behind > 0) parts.push(`${behind} to pull`)
  return parts.length === 0 ? `Current branch: ${name}` : `Current branch: ${name} — ${parts.join(', ')}`
}

/**
 * `ChangedFilesView.swift`'s `discardMessage(for:)`, verbatim — the one that warns a
 * staged discard also drops any separate unstaged half is load-bearing: `restore --source=HEAD
 * --staged --worktree` reverts the whole file, not just the staged half.
 */
function discardMessage(status: GitFileStatus, staged: boolean, name: string): string {
  if (status.kind === 'untracked') {
    return `“${name}” is untracked. Discarding permanently deletes it. This can't be undone.`
  }
  if (staged && status.kind === 'added') {
    return `“${name}” is a new file. Discarding unstages and permanently deletes it. This can't be undone.`
  }
  if (staged) {
    return `This restores “${name}” to the last commit, discarding both its staged and unstaged changes. This can't be undone.`
  }
  return `This reverts your uncommitted changes to “${name}”. This can't be undone.`
}

function discardConfirmAlert(
  status: GitFileStatus,
  staged: boolean,
  actions: { readonly discard: () => void; readonly cancel: () => void },
): AlertSpec {
  const name = displayName(status)
  return {
    title: `Discard changes to “${name}”?`,
    message: discardMessage(status, staged, name),
    buttons: [
      { label: 'Discard', kind: 'destructive', run: actions.discard },
      { label: 'Cancel', kind: 'cancel', run: actions.cancel },
    ],
  }
}

/**
 * The changed-files pane below the file tree: a Staged and an Unstaged section, each shown only
 * when non-empty, then the Commits section (`CommitHistory`), all independently collapsible with the count in the header text, refreshed on
 * `files:changed` — debounced 150ms after the first, undebounced read for a workspace. The Commits section reloads only when
 * the signal says a ref moved, since a saved file cannot change it. The branch header's refresh button re-reads both.
 *
 * Also the write side: stage/unstage run on click, discard confirms first. Every
 * write is serialised on the main process's single `gitQueue`; this view's own job after a write
 * lands is only to re-read status explicitly — the watcher usually fires too, but not
 * when the repository root sits above the watched workspace root.
 */
export class ChangedFilesView implements View {
  readonly el: HTMLElement
  private readonly headerEl: HTMLElement
  private readonly contentEl: HTMLElement
  private workspaceID: string | null = null
  private loaded = false
  private result: WorkspaceGitStatus | null = null
  /** Drives the branch header: all three menu items grey out and the badges become a spinner. */
  private branchActionInFlight = false
  /**
   * Bumped on every read start, not just every workspace switch: a burst of `files:changed` can
   * start a second read while the first is still in flight, and only the one that started last may
   * write `result` when it lands.
   */
  private readSeq = 0
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  /** A ref moved since the last read, so the next one reloads the commit history too. */
  private historyStale = false
  private readonly collapsed = new Set<DiffSide>()
  private readonly history: CommitHistory
  private readonly disposers: Array<() => void> = []
  private disposed = false
  /** The row context menu lives in `document.body` (`openContextMenu`), never row-local DOM, so a
   *  status re-read mid-menu (this pane rebuilds every row on every render) can't yank it away. */
  private closeMenu: (() => void) | null = null
  private alert: AlertSpec | null = null
  private renderedAlert: AlertSpec | null = null
  private alertEl: HTMLElement | null = null

  constructor(private readonly callbacks: ChangedFilesOptions) {
    this.headerEl = h('div', { class: 'changed-files__header' })
    this.contentEl = h('div', { class: 'changed-files__content' })
    this.el = h('div', { class: 'changed-files', role: 'region', 'aria-label': 'Changed files' }, this.headerEl, this.contentEl)
    this.history = new CommitHistory({
      onChange: () => this.render(),
      onOpenCommitDiff: (commit, path) => callbacks.onOpenCommitDiff(commit, path),
      onOpenSource: (path) => {
        const root = this.result?.repositoryRoot
        if (root === null || root === undefined) return
        callbacks.onOpenSource(absolutePath({ kind: 'modified', path, originalPath: null, pathIsValid: true }, root))
      },
    })
    this.disposers.push(window.steward.files.onChanged(this.onFilesChanged))
    document.addEventListener('keydown', this.onKeyDown)
    this.disposers.push(() => document.removeEventListener('keydown', this.onKeyDown))
  }

  /** Escape cancels the open alert — matches `FileViewerView.onKeyDown`. */
  private readonly onKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent) || event.key !== 'Escape' || this.alert === null) return
    const cancel = this.alert.buttons.find((button) => button.kind === 'cancel')
    if (cancel === undefined) return
    event.preventDefault()
    cancel.run()
  }

  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    if (id === this.workspaceID) return
    this.cancelDebounce()
    this.closeContextMenu()
    this.workspaceID = id
    this.loaded = false
    this.result = null
    this.readSeq += 1
    this.historyStale = false
    this.history.show(id)
    // A fetch/pull/push in flight for the workspace switched away from must not carry its spinner
    // and disabled menu onto the one switched into — `gitQueue` is app-wide, so the new workspace's
    // own action would queue behind it anyway; this only affects what the header shows meanwhile.
    this.branchActionInFlight = false
    if (id !== null) this.startRead(id)
    this.render()
  }

  dispose(): void {
    this.disposed = true
    this.history.dispose()
    this.cancelDebounce()
    this.closeContextMenu()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.el.remove()
  }

  private readonly onFilesChanged = (workspaceID: string, signal: WatchSignal): void => {
    if (workspaceID !== this.workspaceID || !(signal.statusChanged || signal.refsChanged)) return
    if (signal.refsChanged) this.historyStale = true
    this.scheduleRead()
  }

  private scheduleRead(): void {
    const id = this.workspaceID
    if (id === null) return
    if (!this.loaded) {
      this.startRead(id)
      return
    }
    this.cancelDebounce()
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      this.startRead(id)
    }, DEBOUNCE_MS)
  }

  private cancelDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
  }

  private startRead(id: string): void {
    this.readSeq += 1
    const seq = this.readSeq
    if (this.historyStale) {
      this.historyStale = false
      this.history.reload()
    }
    window.steward.git
      .status(id)
      .then((result) => {
        if (this.disposed || seq !== this.readSeq) return
        this.result = result
        this.loaded = true
        this.render()
      })
      .catch(() => {
        // Left exactly as it was — the failed read has nothing trustworthy to show instead.
      })
  }

  private render(): void {
    if (this.disposed) return
    const focused = document.activeElement
    const focusIndex = this.focusable().findIndex((el) => el === focused)
    const focusKey = focusIndex === -1 ? undefined : (focused as HTMLElement).dataset.focus
    this.contentEl.replaceChildren()
    this.renderHeader()
    this.renderAlert()
    this.renderContent()
    // The rows are new elements, so the one that had focus is gone; focus its replacement, or the row
    // now in its place when it is gone for good (an amended commit, the last page loaded). Not under
    // an alert: its backdrop stops the mouse but not the keyboard.
    if (focusKey === undefined || this.alert !== null) return
    const rows = this.focusable()
    const target = rows.find((el) => el.dataset.focus === focusKey) ?? rows[Math.min(focusIndex, rows.length - 1)]
    target?.focus({ preventScroll: true })
  }

  private focusable(): HTMLElement[] {
    return [...this.el.querySelectorAll<HTMLElement>('[data-focus]')]
  }

  private renderContent(): void {
    // Blank, not a spinner: the single frame before the first read for this workspace lands.
    if (!this.loaded || this.result === null) return

    const result = this.result
    switch (paneState(result)) {
      case 'notARepository':
        this.contentEl.append(this.message('Not a Git Repository'))
        return
      case 'statusUnreadable':
        this.contentEl.append(this.message('Status Unavailable'))
        return
      case 'empty':
        this.contentEl.append(this.message('No Changes'))
        this.appendHistory()
        return
      case 'populated':
        if (result.staged.length > 0) this.contentEl.append(this.section('Staged', result.staged, 'staged'))
        if (result.unstaged.length > 0) this.contentEl.append(this.section('Unstaged', result.unstaged, 'unstaged'))
        this.appendHistory()
    }
  }

  private appendHistory(): void {
    const el = this.history.element()
    if (el !== null) this.contentEl.append(el)
  }

  /** The alert backdrop covers the whole pane, appended to `this.el` (not `contentEl`) so a status
   *  re-read mid-alert can't rebuild it out from under an open confirm/failure dialog. */
  private renderAlert(): void {
    if (this.alert === this.renderedAlert) return
    this.renderedAlert = this.alert
    this.alertEl?.remove()
    this.alertEl = null
    const spec = this.alert
    if (spec === null) return
    this.alertEl = alertElement(spec)
    this.el.append(this.alertEl)
  }

  /**
   * The branch header above the changed-files list. Absent entirely for
   * `.unknown` — including whenever the status read itself failed, since a failed read always
   * carries `.unknown` too, checked here explicitly so a failure can never draw as a branch. The
   * right-click menu attaches only for a named branch, never a detached HEAD. The ahead/behind
   * counts are read straight off `this.result` — never re-fetched to freshen them.
   */
  private renderHeader(): void {
    this.headerEl.replaceChildren()
    const result = this.result
    if (result === null || result.statusUnreadable) return
    const label = branchLabel(result.branch)
    if (label === null) return
    const attachMenu = result.branch.type === 'named'
    this.headerEl.append(
      h(
        'div',
        {
          class: 'changed-files-branch',
          role: 'group',
          'aria-label': 'Branch',
          title: branchTooltip(label, result.aheadCount, result.behindCount),
          onContextmenu: attachMenu ? onlyMouse((event) => this.showBranchMenu(event)) : null,
        },
        h('i', { class: 'codicon codicon-git-branch changed-files-branch__icon' }),
        h('span', { class: 'changed-files-branch__name' }, label),
        this.branchActionInFlight
          ? h('div', {
              class: 'viewer-spinner changed-files-branch__spinner',
              role: 'progressbar',
              'aria-label': 'Working',
            })
          : this.branchBadges(result.aheadCount, result.behindCount),
        h(
          'button',
          {
            class: 'changed-files-branch__refresh',
            type: 'button',
            'data-focus': 'branch:refresh',
            title: 'Refresh',
            'aria-label': 'Refresh',
            onClick: () => this.refresh(),
          },
          h('i', { class: 'codicon codicon-refresh' }),
        ),
      ),
    )
  }

  private branchBadges(ahead: number, behind: number): HTMLElement {
    return h(
      'span',
      { class: 'changed-files-branch__badges' },
      ahead > 0
        ? h(
            'span',
            { class: 'changed-files-branch__badge changed-files-branch__badge--ahead', role: 'img', 'aria-label': `${ahead} ahead` },
            h('i', { class: 'codicon codicon-arrow-up' }),
            String(ahead),
          )
        : null,
      behind > 0
        ? h(
            'span',
            { class: 'changed-files-branch__badge changed-files-branch__badge--behind', role: 'img', 'aria-label': `${behind} behind` },
            h('i', { class: 'codicon codicon-arrow-down' }),
            String(behind),
          )
        : null,
    )
  }

  private showBranchMenu(event: MouseEvent): void {
    this.closeContextMenu()
    const inFlight = this.branchActionInFlight
    const items: MenuItem[] = [
      { label: 'Fetch', disabled: inFlight, run: () => this.performFetch() },
      { label: 'Pull', disabled: inFlight, run: () => this.performPull() },
      { label: 'Push', disabled: inFlight, run: () => this.performPush() },
    ]
    this.closeMenu = openContextMenu(event, items)
  }

  private performFetch(): void {
    this.performBranchAction((id) => window.steward.git.fetch(id))
  }

  private performPull(): void {
    this.performBranchAction((id) => window.steward.git.pull(id))
  }

  private performPush(): void {
    this.performBranchAction((id) => window.steward.git.push(id))
  }

  private performBranchAction(run: (id: string) => Promise<GitNetworkOutcome>): void {
    const id = this.workspaceID
    if (id === null || this.branchActionInFlight) return
    this.branchActionInFlight = true
    this.render()
    run(id)
      .then((outcome) => this.afterBranchAction(id, outcome))
      .catch(() => this.afterBranchAction(id, { ok: false, message: 'The request failed.' }))
  }

  private afterBranchAction(id: string, outcome: GitNetworkOutcome): void {
    if (this.disposed) return
    this.branchActionInFlight = false
    if (!outcome.ok) {
      this.alert = failureAlert(outcome.message, () => {
        this.alert = null
        this.render()
      })
      this.render()
      return
    }
    this.render()
    // Explicit refresh, same reasoning as `afterWrite`: picks up the fresh ahead/behind counts too.
    if (id !== this.workspaceID) return
    this.historyStale = true
    this.startRead(id)
  }

  private refresh(): void {
    const id = this.workspaceID
    if (id === null) return
    this.cancelDebounce()
    this.historyStale = true
    this.startRead(id)
  }

  private message(title: string): HTMLElement {
    return h('div', { class: 'changed-files-message', role: 'status' }, h('div', { class: 'changed-files-message__title' }, title))
  }

  private section(title: string, files: readonly GitFileStatus[], side: DiffSide): HTMLElement {
    const expanded = !this.collapsed.has(side)
    const header = h(
      'div',
      {
        class: 'changed-files-section__header',
        'data-focus': `section:${side}`,
        role: 'button',
        tabindex: 0,
        'aria-expanded': String(expanded),
        onClick: () => this.toggle(side),
        onKeydown: onEnterOrSpace(() => this.toggle(side)),
      },
      h('i', { class: `codicon codicon-chevron-${expanded ? 'down' : 'right'} changed-files-section__chevron` }),
      h('span', {}, `${title} (${files.length})`),
    )
    const rows = expanded ? files.map((status) => this.row(status, side)) : []
    return h('div', { class: 'changed-files-section' }, header, ...rows)
  }

  private toggle(side: DiffSide): void {
    if (!this.collapsed.delete(side)) this.collapsed.add(side)
    this.render()
  }

  private row(status: GitFileStatus, side: DiffSide): HTMLElement {
    // Half opacity and no actions for a row `isDiffViewable` refuses — a non-UTF-8 path or an
    // untracked-directory entry — matching `GitFileStatus`'s own diff-viewability, not a re-derived rule.
    const dim = !isDiffViewable(status)
    const secondary = secondaryLine(status)
    return h(
      'div',
      {
        class: `changed-file-row${dim ? ' changed-file-row--dim' : ''}`,
        'data-path': status.path,
        'data-side': side,
        title: status.originalPath !== null ? `${status.originalPath} → ${status.path}` : status.path,
        onClick: dim ? null : () => this.callbacks.onOpenDiff(status.path, side),
        // The whole menu is attached only for a valid UTF-8 path — not merely disabled,
        // absent — even for an otherwise-dim untracked-directory row (stage/discard still apply to it).
        onContextmenu: status.pathIsValid ? onlyMouse((event) => this.showContextMenu(event, status, side)) : null,
      },
      h('span', { class: `changed-file-row__badge ${BADGE_CLASS[status.kind]}` }, BADGE_LETTER[status.kind]),
      h(
        'div',
        { class: 'changed-file-row__main' },
        h('span', { class: 'changed-file-row__name' }, displayName(status)),
        secondary !== null ? h('span', { class: 'changed-file-row__secondary' }, secondary) : null,
      ),
    )
  }

  private showContextMenu(event: MouseEvent, status: GitFileStatus, side: DiffSide): void {
    this.closeContextMenu()
    const items: MenuItem[] = []
    if (isOpenable(status)) {
      items.push({ label: 'Open Source', run: () => this.openSource(status) })
    }
    const staged = side === 'staged'
    items.push(
      staged
        ? { label: 'Unstage', run: () => this.performUnstage(status) }
        : { label: 'Stage', run: () => this.performStage(status) },
    )
    items.push({ label: 'Discard Changes…', run: () => this.confirmDiscard(status, staged) })
    if (items.length > 0) this.closeMenu = openContextMenu(event, items)
  }

  private closeContextMenu(): void {
    this.closeMenu?.()
    this.closeMenu = null
  }

  private openSource(status: GitFileStatus): void {
    const root = this.result?.repositoryRoot
    if (root === null || root === undefined) return
    this.callbacks.onOpenSource(absolutePath(status, root))
  }

  /** Runs `write` and always resolves `afterWrite` — a rejected bridge call reads as a failure, same as a git error. */
  private runWrite(id: string, context: string, write: () => Promise<GitWriteOutcome>): void {
    write()
      .then((outcome) => this.afterWrite(id, outcome))
      .catch(() => this.afterWrite(id, { ok: false, message: `${context}: the request failed.` }))
  }

  private performStage(status: GitFileStatus): void {
    const id = this.workspaceID
    if (id === null) return
    this.runWrite(id, 'Could not stage file', () => window.steward.git.stage(id, status.path))
  }

  private performUnstage(status: GitFileStatus): void {
    const id = this.workspaceID
    if (id === null) return
    this.runWrite(id, 'Could not unstage file', () => window.steward.git.unstage(id, status.path))
  }

  private confirmDiscard(status: GitFileStatus, staged: boolean): void {
    this.alert = discardConfirmAlert(status, staged, {
      discard: () => {
        this.alert = null
        this.render()
        this.performDiscard(status, staged)
      },
      cancel: () => {
        this.alert = null
        this.render()
      },
    })
    this.render()
  }

  private performDiscard(status: GitFileStatus, staged: boolean): void {
    const id = this.workspaceID
    if (id === null) return
    this.runWrite(id, 'Could not discard changes', () => window.steward.git.discard(id, status, staged))
  }

  private afterWrite(id: string, outcome: GitWriteOutcome): void {
    if (this.disposed) return
    if (!outcome.ok) {
      this.alert = failureAlert(outcome.message, () => {
        this.alert = null
        this.render()
      })
      this.render()
      return
    }
    // Explicit refresh: don't rely solely on the watcher, which can't see the write
    // when the repository root sits above the watched workspace root.
    if (id === this.workspaceID) this.startRead(id)
  }
}
