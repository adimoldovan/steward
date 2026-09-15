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
  })

  function refresh(): void {
    labelEl.textContent = worktreeNameLabel(name, options.usedNames, options.currentBranch)
    confirmButton.disabled = !canRename()
  }

  function confirm(): void {
    if (!canRename()) return
    options.onRename(name.trim())
    close()
  }

  const cancelButton = h(
    'button',
    { class: 'rename-branch-sheet__cancel', type: 'button', onClick: () => close() },
    'Cancel',
  )
  // `type="submit"`, no keydown handler on the field: Return fires the form's `submit` (the
  // default-action button), which stays disabled for an empty/invalid/unchanged/taken name — the
  // one place submitting is handled, matching Steward's own comment on the sheet it ports.
  const confirmButton = h('button', { class: 'rename-branch-sheet__confirm', type: 'submit' }, 'Rename')

  const panelEl = h(
    'form',
    {
      class: 'rename-branch-sheet__panel',
      role: 'dialog',
      'aria-label': 'Rename Branch',
      onSubmit: (event: Event) => {
        event.preventDefault()
        confirm()
      },
    },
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
