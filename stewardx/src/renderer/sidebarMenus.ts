import { names } from '../shared/grouping.ts'
import { resolvedGroup, rootWorkspaces, type Workspace } from '../shared/workspace.ts'
import type { MenuEntry } from './fileTreeMenu.ts'

/**
 * The two row menus and the Group submenu, as values. Steward builds a structurally different menu
 * for a workspace row and for a worktree row rather than one menu with items hidden (survey §1a,
 * §1b), and so do these.
 *
 * `canMutate` is the sidebar's *last read*, not a stored flag (P5-R10/P5-R19): while the config is
 * unparseable every mutating item is absent, not disabled, leaving only the two read-only ones.
 */
export interface RowMenuActions {
  readonly rename: (event: MouseEvent) => void
  readonly openGroupMenu: (event: MouseEvent) => void
  readonly copyPath: () => void
  readonly reveal: () => void
  readonly remove: () => void
  readonly archive: () => void
}

export function workspaceMenuEntries(actions: RowMenuActions, canMutate: boolean): MenuEntry[] {
  const head: MenuEntry[] = canMutate
    ? [
        { label: 'Rename…', run: actions.rename },
        { label: 'Group ▸', run: actions.openGroupMenu },
        'separator',
      ]
    : []
  const tail: MenuEntry[] = canMutate
    ? ['separator', { label: 'Remove from StewardX…', run: actions.remove }]
    : []
  return [
    ...head,
    { label: 'Copy Path', run: actions.copyPath },
    { label: 'Reveal in Finder', run: actions.reveal },
    ...tail,
  ]
}

/** No Group (worktrees are not grouped) and no Remove — a worktree's only way out is Archive. */
export function worktreeMenuEntries(actions: RowMenuActions, canMutate: boolean): MenuEntry[] {
  const tail: MenuEntry[] = canMutate
    ? [
        'separator',
        { label: 'Rename…', run: actions.rename },
        'separator',
        // Plain, not destructive: archiving is reversible and must not read as dangerous
        // (survey §1b item 11). StewardX has no dirty check, so it also never confirms.
        { label: 'Archive', run: actions.archive },
      ]
    : []
  return [
    { label: 'Copy Path', run: actions.copyPath },
    { label: 'Reveal in Finder', run: actions.reveal },
    ...tail,
  ]
}

/**
 * The existing groups in display order, then `None`, then `New Group…`. A group is a name on its
 * members, so every one of these — `None` included — is a single `setGroup`; only `New Group…` has
 * to ask for the name first.
 */
export function groupMenuEntries(
  workspace: Workspace,
  workspaces: readonly Workspace[],
  pick: (group: string | null) => void,
  newGroup: (event: MouseEvent) => void,
): MenuEntry[] {
  const current = resolvedGroup(workspace)
  return [
    ...names(rootWorkspaces(workspaces)).map(
      (name): MenuEntry => ({ label: name, checked: name === current, run: () => pick(name) }),
    ),
    'separator',
    { label: 'None', checked: current === null, run: () => pick(null) },
    'separator',
    { label: 'New Group…', run: newGroup },
  ]
}
