import { directory, type GitFileKind, type GitFileStatus } from '../shared/gitStatus.ts'

export const BADGE_LETTER: Record<GitFileKind, string> = {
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
export const BADGE_CLASS: Record<GitFileKind, string> = {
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
