import { h, onEnterOrSpace, onlyMouse } from './dom.ts'
import { formatRelative } from './relativeTime.ts'
import { openContextMenu, type MenuItem } from './fileTreeMenu.ts'
import { BADGE_CLASS, BADGE_LETTER, secondaryLine } from './changedFileRow.ts'
import { COMMIT_PAGE_SIZE, MAX_COMMIT_LIMIT, type GitCommit, type GitLog } from '../shared/gitLog.ts'
import { displayName, isDiffViewable, isOpenable, type GitFileStatus } from '../shared/gitStatus.ts'

export interface CommitHistoryOptions {
  /** Something drawn or removed: the owner renders again. */
  readonly onChange: () => void
  readonly onOpenCommitDiff: (commit: string, path: string) => void
  /** Receives the path as the commit lists it, relative to the repository root. */
  readonly onOpenSource: (path: string) => void
}

function tooltip(commit: GitCommit): string {
  const only = commit.branchOnly ? '\nOnly on this branch' : ''
  return `${commit.hash}\n${commit.author}, ${new Date(commit.date).toLocaleString()}${only}\n\n${commit.message}`
}

const RELATIVE = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' })

/** "3 hr. ago". The exact time is in the row's tooltip. */
export function relativeTime(date: string, now = Date.now(), format = RELATIVE): string {
  const ms = Date.parse(date) - now
  return Number.isNaN(ms) ? '' : formatRelative(ms / 1000, format)
}

function pill(kind: 'upstream' | 'base' | 'tag', text: string): HTMLElement {
  return h('span', { class: `commit-row__tag commit-row__tag--${kind}` }, text)
}

/**
 * The Commit history section under the changed files: the branch's recent commits, a click on one lists
 * its files, a click on a file opens that commit's diff. Commit text is untrusted, so it only ever
 * reaches the DOM as text nodes.
 */
export class CommitHistory {
  private workspaceID: string | null = null
  private limit = COMMIT_PAGE_SIZE
  private log: GitLog | null = null
  private collapsed = false
  private readonly expanded = new Set<string>()
  /** A commit's files, read on its first expand and kept for that hash. */
  private readonly files = new Map<string, readonly GitFileStatus[]>()
  /** Like `ChangedFilesView.readSeq`: only the newest read may write. */
  private seq = 0
  /** File reads outlive log reloads; only a workspace switch or dispose invalidates them. */
  private fileSeq = 0
  private closeMenu: (() => void) | null = null
  private disposed = false

  constructor(private readonly options: CommitHistoryOptions) {}

  show(workspaceID: string | null): void {
    this.workspaceID = workspaceID
    this.limit = COMMIT_PAGE_SIZE
    this.expanded.clear()
    this.files.clear()
    this.log = null
    this.seq += 1
    this.fileSeq += 1
    this.closeContextMenu()
    if (workspaceID !== null) this.read()
  }

  reload(): void {
    if (this.workspaceID !== null) this.read()
  }

  element(): HTMLElement | null {
    const log = this.log
    if (log === null || log.commits.length === 0) return null
    const expanded = !this.collapsed
    const toggle = (): void => {
      this.collapsed = !this.collapsed
      this.options.onChange()
    }
    const header = h(
      'div',
      {
        class: 'changed-files-section__header',
        'data-focus': 'section:history',
        role: 'button',
        tabindex: 0,
        'aria-expanded': String(expanded),
        onClick: toggle,
        onKeydown: onEnterOrSpace(toggle),
      },
      h('i', { class: `codicon codicon-chevron-${expanded ? 'down' : 'right'} changed-files-section__chevron` }),
      h('span', {}, `Commit history (${log.commits.length})`),
    )
    const rows: HTMLElement[] = []
    if (expanded) {
      for (const commit of log.commits) {
        rows.push(this.commitRow(commit, log))
        if (this.expanded.has(commit.hash)) rows.push(...this.fileRows(commit.hash))
      }
      if (log.hasMore && this.limit + COMMIT_PAGE_SIZE <= MAX_COMMIT_LIMIT) rows.push(this.moreRow())
    }
    return h('div', { class: 'changed-files-section commit-history' }, header, ...rows)
  }

  dispose(): void {
    this.disposed = true
    this.seq += 1
    this.fileSeq += 1
    this.closeContextMenu()
  }

  private read(): void {
    const id = this.workspaceID
    if (id === null) return
    this.seq += 1
    const seq = this.seq
    window.stewardx.git
      .log(id, this.limit)
      .then((log) => {
        if (this.disposed || seq !== this.seq) return
        this.log = log
        this.options.onChange()
      })
      .catch(() => {
        // Left as it was: a failed read has nothing trustworthy to show instead.
      })
  }

  private commitRow(commit: GitCommit, log: GitLog): HTMLElement {
    const toggle = (): void => this.toggleCommit(commit.hash)
    const dot = ['commit-row__dot', commit.pushed ? '' : 'commit-row__dot--unpushed', commit.branchOnly ? 'commit-row__dot--branch' : '']
    // With a base, the commits it already holds are the ones to look past.
    const inherited = log.base !== null && !commit.branchOnly
    return h(
      'div',
      {
        class: `commit-row${inherited ? ' commit-row--inherited' : ''}`,
        'data-commit': commit.hash,
        'data-focus': `commit:${commit.hash}`,
        role: 'button',
        tabindex: 0,
        'aria-expanded': String(this.expanded.has(commit.hash)),
        title: tooltip(commit),
        onClick: toggle,
        onKeydown: onEnterOrSpace(toggle),
      },
      h('span', { class: dot.filter((c) => c !== '').join(' ') }),
      h(
        'div',
        { class: 'commit-row__line' },
        h('span', { class: 'commit-row__subject' }, commit.subject),
        log.upstream?.hash === commit.hash ? pill('upstream', log.upstream.name) : null,
        // A branch that tracks its base (`git switch -c feat origin/main`) would show the same name twice.
        log.base?.hash === commit.hash && log.base.name !== log.upstream?.name ? pill('base', log.base.name) : null,
        ...commit.tags.map((tag) => pill('tag', tag)),
      ),
      h(
        'div',
        { class: 'commit-row__meta' },
        h('span', { class: 'commit-row__author' }, commit.author),
        h('span', {}, '·'),
        h('span', { class: 'commit-row__time' }, relativeTime(commit.date)),
        h('span', {}, '·'),
        h('span', { class: 'commit-row__hash' }, commit.hash.slice(0, 7)),
      ),
    )
  }

  private toggleCommit(hash: string): void {
    if (this.expanded.delete(hash)) {
      this.options.onChange()
      return
    }
    this.expanded.add(hash)
    this.options.onChange()
    const id = this.workspaceID
    if (id === null || this.files.has(hash)) return
    const seq = this.fileSeq
    window.stewardx.git
      .commitFiles(id, hash)
      .then((files) => {
        if (this.disposed || seq !== this.fileSeq) return
        if (files === null) {
          this.expanded.delete(hash)
        } else {
          this.files.set(hash, files)
        }
        this.options.onChange()
      })
      .catch(() => {
        this.expanded.delete(hash)
        this.options.onChange()
      })
  }

  private fileRows(hash: string): HTMLElement[] {
    return (this.files.get(hash) ?? []).map((status) => {
      const dim = !isDiffViewable(status)
      const secondary = secondaryLine(status)
      return h(
        'div',
        {
          class: `changed-file-row${dim ? ' changed-file-row--dim' : ''}`,
          'data-path': status.path,
          'data-side': 'commit',
          title: status.originalPath !== null ? `${status.originalPath} → ${status.path}` : status.path,
          onClick: dim ? null : () => this.options.onOpenCommitDiff(hash, status.path),
          onContextmenu: isOpenable(status) ? onlyMouse((event) => this.showMenu(event, status)) : null,
        },
        h('span', { class: `changed-file-row__badge ${BADGE_CLASS[status.kind]}` }, BADGE_LETTER[status.kind]),
        h(
          'div',
          { class: 'changed-file-row__main' },
          h('span', { class: 'changed-file-row__name' }, displayName(status)),
          secondary !== null ? h('span', { class: 'changed-file-row__secondary' }, secondary) : null,
        ),
      )
    })
  }

  private showMenu(event: MouseEvent, status: GitFileStatus): void {
    this.closeContextMenu()
    const items: MenuItem[] = [{ label: 'Open Source', run: () => this.options.onOpenSource(status.path) }]
    this.closeMenu = openContextMenu(event, items)
  }

  private moreRow(): HTMLElement {
    const more = (): void => {
      this.limit += COMMIT_PAGE_SIZE
      this.read()
    }
    return h(
      'div',
      { class: 'commit-history__more', 'data-focus': 'more', role: 'button', tabindex: 0, onClick: more, onKeydown: onEnterOrSpace(more) },
      'Load more',
    )
  }

  private closeContextMenu(): void {
    this.closeMenu?.()
    this.closeMenu = null
  }
}
