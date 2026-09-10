import { h, type View } from './dom.ts'
import {
  directory,
  displayName,
  isDiffViewable,
  paneState,
  type GitFileKind,
  type GitFileStatus,
  type WorkspaceGitStatus,
} from '../shared/gitStatus.ts'
import type { WatchSignal } from '../main/fileSystem.ts'
import type { Workspace } from '../shared/workspace.ts'

/** Every read after the first for a workspace is debounced; a burst of `files:changed` collapses into one. */
const DEBOUNCE_MS = 150

export interface ChangedFilesOptions {
  /** The renderer names a path and a side; Task 7 wires the main process's diff opener to this. */
  readonly onOpenDiff: (path: string, staged: boolean) => void
}

const BADGE_LETTER: Record<GitFileKind, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typeChanged: 'T',
  untracked: '?',
  conflicted: '!',
}

/** `ChangedFileRow.swift` badge colors: orange/green/red/blue/secondary, folded onto the four we draw. */
const BADGE_CLASS: Record<GitFileKind, string> = {
  modified: 'changed-file-row__badge--modified',
  typeChanged: 'changed-file-row__badge--modified',
  added: 'changed-file-row__badge--added',
  deleted: 'changed-file-row__badge--deleted',
  conflicted: 'changed-file-row__badge--deleted',
  renamed: 'changed-file-row__badge--renamed',
  copied: 'changed-file-row__badge--renamed',
  untracked: 'changed-file-row__badge--untracked',
}

function onEnterOrSpace(handler: () => void): (event: Event) => void {
  return (event) => {
    if (!(event instanceof KeyboardEvent)) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    handler()
  }
}

/** `"← <originalPath>"` for a rename/copy, otherwise the containing directory (or nothing at the repo root). */
function secondaryLine(status: GitFileStatus): string | null {
  if ((status.kind === 'renamed' || status.kind === 'copied') && status.originalPath !== null) {
    return `← ${status.originalPath}`
  }
  return directory(status)
}

/**
 * The changed-files pane below the file tree (survey-status.md §4, §6, §7): a Staged and an Unstaged
 * section, each shown only when non-empty and independently collapsible with the count in the header
 * text, refreshed on `files:changed` — debounced 150ms after the first, undebounced read for a
 * workspace. Leaves an empty slot at the top for Task 8's branch header.
 */
export class ChangedFilesView implements View {
  readonly el: HTMLElement
  private readonly contentEl: HTMLElement
  private workspaceID: string | null = null
  private loaded = false
  private result: WorkspaceGitStatus | null = null
  /**
   * Bumped on every read start, not just every workspace switch: a burst of `files:changed` can
   * start a second read while the first is still in flight, and only the one that started last may
   * write `result` when it lands.
   */
  private readSeq = 0
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private stagedExpanded = true
  private unstagedExpanded = true
  private readonly disposers: Array<() => void> = []
  private disposed = false

  constructor(private readonly callbacks: ChangedFilesOptions) {
    const headerSlot = h('div', { class: 'changed-files__header' })
    this.contentEl = h('div', { class: 'changed-files__content' })
    this.el = h('div', { class: 'changed-files' }, headerSlot, this.contentEl)
    this.disposers.push(window.stewardx.files.onChanged(this.onFilesChanged))
  }

  show(workspace: Workspace | null): void {
    const id = workspace?.id ?? null
    if (id === this.workspaceID) return
    this.cancelDebounce()
    this.workspaceID = id
    this.loaded = false
    this.result = null
    this.readSeq += 1
    if (id !== null) this.startRead(id)
    this.render()
  }

  dispose(): void {
    this.disposed = true
    this.cancelDebounce()
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    this.el.remove()
  }

  private readonly onFilesChanged = (workspaceID: string, _signal: WatchSignal): void => {
    if (workspaceID !== this.workspaceID) return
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
    window.stewardx.git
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
    this.contentEl.replaceChildren()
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
        return
      case 'populated':
        if (result.staged.length > 0) this.contentEl.append(this.section('Staged', result.staged, true))
        if (result.unstaged.length > 0) this.contentEl.append(this.section('Unstaged', result.unstaged, false))
    }
  }

  private message(title: string): HTMLElement {
    return h('div', { class: 'changed-files-message' }, h('div', { class: 'changed-files-message__title' }, title))
  }

  private section(title: string, files: readonly GitFileStatus[], staged: boolean): HTMLElement {
    const expanded = staged ? this.stagedExpanded : this.unstagedExpanded
    const header = h(
      'div',
      {
        class: 'changed-files-section__header',
        role: 'button',
        tabindex: 0,
        'aria-expanded': String(expanded),
        onClick: () => this.toggle(staged),
        onKeydown: onEnterOrSpace(() => this.toggle(staged)),
      },
      h('i', { class: `codicon codicon-chevron-${expanded ? 'down' : 'right'} changed-files-section__chevron` }),
      h('span', {}, `${title} (${files.length})`),
    )
    const rows = expanded ? files.map((status) => this.row(status, staged)) : []
    return h('div', { class: 'changed-files-section' }, header, ...rows)
  }

  private toggle(staged: boolean): void {
    if (staged) this.stagedExpanded = !this.stagedExpanded
    else this.unstagedExpanded = !this.unstagedExpanded
    this.render()
  }

  private row(status: GitFileStatus, staged: boolean): HTMLElement {
    // Half opacity and no actions for a row `isDiffViewable` refuses — a non-UTF-8 path or an
    // untracked-directory entry — matching `GitFileStatus`'s own diff-viewability, not a re-derived rule.
    const dim = !isDiffViewable(status)
    const secondary = secondaryLine(status)
    return h(
      'div',
      {
        class: `changed-file-row${dim ? ' changed-file-row--dim' : ''}`,
        'data-path': status.path,
        'data-staged': String(staged),
        title: status.originalPath !== null ? `${status.originalPath} → ${status.path}` : status.path,
        onClick: dim ? null : () => this.callbacks.onOpenDiff(status.path, staged),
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
}
