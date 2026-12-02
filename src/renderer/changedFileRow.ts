import { h } from './dom.ts'
import { directory, displayName, isDiffViewable, type GitFileKind, type GitFileStatus } from '../shared/gitStatus.ts'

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

const BADGE_LABEL: Record<GitFileKind, string> = {
  modified: 'Modified',
  added: 'Added',
  deleted: 'Deleted',
  renamed: 'Renamed',
  copied: 'Copied',
  typeChanged: 'Type changed',
  untracked: 'Untracked',
  conflicted: 'Conflicted',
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

/** `"← <originalPath>"` for a rename/copy, otherwise the containing directory (or nothing at the repo root). */
export function secondaryLine(status: GitFileStatus): string | null {
  if ((status.kind === 'renamed' || status.kind === 'copied') && status.originalPath !== null) {
    return `← ${status.originalPath}`
  }
  return directory(status)
}

/** One file row. Half opacity and no click for a row `isDiffViewable` refuses: a non-UTF-8 path or an untracked-directory entry. */
export function changedFileRow(
  status: GitFileStatus,
  side: string,
  onOpen: () => void,
  onContextmenu: ((event: Event) => void) | null,
): HTMLElement {
  const dim = !isDiffViewable(status)
  const secondary = secondaryLine(status)
  const id = crypto.randomUUID()
  return h(
    'div',
    {
      class: `changed-file-row${dim ? ' changed-file-row--dim' : ''}`,
      role: 'listitem',
      'aria-labelledby': `${id}-badge ${id}-name`,
      'aria-describedby': secondary !== null ? `${id}-secondary` : null,
      'data-path': status.path,
      'data-side': side,
      title: status.originalPath !== null ? `${status.originalPath} → ${status.path}` : status.path,
      onClick: dim ? null : onOpen,
      onContextmenu,
    },
    h('span', { class: `changed-file-row__badge ${BADGE_CLASS[status.kind]}`, id: `${id}-badge`, role: 'img', 'aria-label': BADGE_LABEL[status.kind] }, BADGE_LETTER[status.kind]),
    h(
      'div',
      { class: 'changed-file-row__main' },
      h('span', { class: 'changed-file-row__name', id: `${id}-name` }, displayName(status)),
      secondary !== null ? h('span', { class: 'changed-file-row__secondary', id: `${id}-secondary` }, secondary) : null,
    ),
  )
}
