import { h } from './dom.ts'
import { mountOverlay } from './overlay.ts'
import { canUseWorktreeName, worktreeNameLabel } from '../shared/newWorktreeSheet.ts'

/**
 * The branch-rename sheet (ported from `Steward/Views/RenameBranchSheet.swift`): renames a
 * worktree's git branch, leaving its folder untouched. `canUseWorktreeName`/`worktreeNameLabel`
 * (`shared/newWorktreeSheet.ts`) are Swift's `canRename`/`WorktreeNameValidationLabel` verbatim —
 * there is no second gate here to drift from them.
 */
export interface RenameBranchSheetOptions {
  /** The branch the worktree is currently on — seeded into the field and the name a no-op is
   *  detected against. */
  readonly currentBranch: string
  /** Names already taken by *other* worktrees' branches, from the branch cache — best effort;
   *  git still catches anything the cache misses at rename time. */
  readonly usedNames: ReadonlySet<string>
  /** Called with the trimmed new name when the user confirms. The caller runs the git rename. */
  readonly onRename: (name: string) => void
}

/**
 * Opens the sheet, appended to the document via `mountOverlay`. Returns an idempotent closer, same
 * as every other prompt/sheet here.
 */
export function openRenameBranchSheet(options: RenameBranchSheetOptions): () => void {
  let name = options.currentBranch

  function canRename(): boolean {
    return canUseWorktreeName(name, options.usedNames, options.currentBranch)
  }

  function commit(): void {
    if (!canRename()) return
    options.onRename(name.trim())
    close()
  }

  const labelEl = h('div', { class: 'rename-branch-sheet__hint' })
  const nameInput = h('input', {
    class: 'rename-branch-sheet__field',
    type: 'text',
    placeholder: 'Branch name',
    value: name,
    onInput: (event: Event) => {
      name = (event.target as HTMLInputElement).value
      refresh()
    },
    // Ruling P6-R33: `newWorktreeSheet.ts`'s own idiom, not a `<form>` — a bare submit with no
    // `action` navigates the renderer (losing every pane), and `preventDefault()` guarding that
    // has no test coverage of its own in an HTML form. Return and the button both route through
    // `commit()`, which re-checks `canRename()` either way, so submitting is still handled once.
    onKeydown: (event: Event) => {
      if (event instanceof KeyboardEvent && event.key === 'Enter' && canRename()) commit()
    },
  })

  function refresh(): void {
    labelEl.textContent = worktreeNameLabel(name, options.usedNames, options.currentBranch)
    confirmButton.disabled = !canRename()
  }

  const cancelButton = h(
    'button',
    { class: 'rename-branch-sheet__cancel', type: 'button', onClick: () => close() },
    'Cancel',
  )
  const confirmButton = h(
    'button',
    { class: 'rename-branch-sheet__confirm', type: 'button', onClick: commit },
    'Rename',
  )

  const panelEl = h(
    'div',
    { class: 'rename-branch-sheet__panel', role: 'dialog', 'aria-label': 'Rename Branch' },
    h(
      'div',
      { class: 'rename-branch-sheet__header' },
      h('div', { class: 'rename-branch-sheet__title' }, 'Rename Branch'),
      h('div', { class: 'rename-branch-sheet__subtitle' }, 'The worktree folder is unchanged.'),
    ),
    nameInput,
    labelEl,
    h('div', { class: 'rename-branch-sheet__footer' }, cancelButton, confirmButton),
  )
  const el = h('div', { class: 'rename-branch-sheet' }, panelEl)
  const close = mountOverlay(el, { boundary: panelEl })

  refresh()
  nameInput.focus()
  nameInput.select()
  return close
}
