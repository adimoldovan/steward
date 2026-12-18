import { names } from '../shared/grouping.ts'
import { WORK_STATUS_LABEL, WORK_STATUSES } from '../shared/status.ts'
import { resolvedGroup, rootWorkspaces, type WorkStatus, type Workspace } from '../shared/workspace.ts'
import type { MenuEntry } from './fileTreeMenu.ts'

/**
 * The two row menus and the Group submenu, as values. A workspace row and a worktree row get
 * structurally different menus rather than one menu with items hidden.
 *
 * `canMutate` is the sidebar's *last read*, not a stored flag: while the config is
 * unparseable every mutating item is absent, not disabled, leaving only the two read-only ones.
 */
/** `parentParked`: the row is parked through its root, so only the root's own menu can unpark it.
 *  `permanent`: the row is never idle or parked, so it has no Park item and Set to Idle is disabled. */
export type ParkState = 'unparked' | 'parked' | 'parentParked' | 'permanent'

export interface RowMenuActions {
  readonly rename: () => void
  /** Opens `entries` in place of the menu that is open. */
  readonly openSubmenu: (event: MouseEvent, entries: readonly MenuEntry[]) => void
  readonly openGroupMenu: (event: MouseEvent) => void
  readonly openWorkStatusMenu: (event: MouseEvent) => void
  readonly openSettings: () => void
  readonly copyPath: () => void
  readonly copyBranchName: () => void
  readonly reveal: () => void
  readonly remove: () => void
  readonly archive: () => void
  readonly openOnGitHub: () => void
  readonly openInVSCode: () => void
  readonly openInITerm: () => void
  readonly openPullRequest: () => void
  readonly copyPullRequestLink: () => void
  readonly checkPullRequestState: () => void
  readonly setToIdle: () => void
  readonly togglePark: () => void
  readonly toggleOnHold: () => void
  readonly togglePermanent: () => void
}

/** What a worktree row's PR items are built from: the PR the row shows, and whether its branch is known. */
export interface WorktreePullRequestMenu {
  readonly pullRequestNumber: number | null
  readonly branchKnown: boolean
}

/** The menu's sections, in order, with a divider between each two that are not empty. */
function sections(...groups: readonly MenuEntry[][]): MenuEntry[] {
  return groups.filter((group) => group.length > 0).flatMap((group, i) => (i === 0 ? group : ['separator' as const, ...group]))
}

/**
 * The jump-out actions: other apps, Finder and the path. All read-only, so they show regardless
 * of `canMutate`.
 */
function revealEntries(actions: RowMenuActions): MenuEntry[] {
  return [
    { label: 'Open in VS Code', run: actions.openInVSCode },
    { label: 'Open in iTerm2', run: actions.openInITerm },
    { label: 'Reveal in Finder', run: actions.reveal },
    { label: 'Copy Path', run: actions.copyPath },
  ]
}

/**
 * Set to Idle writes no config, so `canMutate` does not gate it; a workspace that is not running
 * has nothing to stop, so the item is disabled there. Park writes the config, so it is gated, and
 * stops the workspace too: parked is idle and set aside.
 */
function idleEntries(actions: RowMenuActions, canMutate: boolean, isRunning: boolean, park: ParkState): MenuEntry[] {
  const permanent = park === 'permanent'
  const parkEntries: MenuEntry[] = canMutate
    ? [
        ...(permanent
          ? []
          : [{ label: park === 'unparked' ? 'Park' : 'Unpark', disabled: park === 'parentParked', run: actions.togglePark }]),
        { label: 'Permanent', checked: permanent, run: actions.togglePermanent },
      ]
    : []
  return [{ label: 'Set to Idle', disabled: !isRunning || permanent, run: actions.setToIdle }, ...parkEntries]
}

/** Sections Open, Reveal, Manage, then the way out. */
export function workspaceMenuEntries(
  actions: RowMenuActions,
  canMutate: boolean,
  isGitRepo: boolean,
  isRunning: boolean,
  park: ParkState,
): MenuEntry[] {
  const manage: MenuEntry[] = canMutate
    ? [
        { label: 'Rename…', run: actions.rename },
        { label: 'Group ▸', run: actions.openGroupMenu },
        { label: 'Work Status ▸', run: actions.openWorkStatusMenu },
        { label: 'Settings…', run: actions.openSettings },
      ]
    : []
  return sections(
    isGitRepo ? [{ label: 'Open on GitHub', run: actions.openOnGitHub }] : [],
    revealEntries(actions),
    [...idleEntries(actions, canMutate, isRunning, park), ...manage],
    canMutate ? [{ label: 'Remove from Steward…', danger: true, run: actions.remove }] : [],
  )
}

/**
 * Items grouped into submenus. A submenu replaces this menu, so its labels say the verb again. On
 * Hold instead of Group (a worktree has that one group only) and no Remove — a worktree's only way
 * out is Archive. Open, Copy and GitHub are read-only, so `canMutate` does not gate them.
 */
export function worktreeMenuEntries(
  actions: RowMenuActions,
  canMutate: boolean,
  isGitRepo: boolean,
  pullRequest: WorktreePullRequestMenu,
  isRunning: boolean,
  park: ParkState,
  onHold: boolean,
): MenuEntry[] {
  const hasPullRequest = pullRequest.pullRequestNumber !== null
  const submenu = (label: string, entries: readonly MenuEntry[]): MenuEntry => ({
    label: `${label} ▸`,
    run: (event) => actions.openSubmenu(event, entries),
  })
  const gitHub: MenuEntry[] = [
    ...(hasPullRequest ? [{ label: `Open Pull Request #${pullRequest.pullRequestNumber}`, run: actions.openPullRequest }] : []),
    ...(isGitRepo ? [{ label: 'Open on GitHub', run: actions.openOnGitHub }] : []),
    ...(hasPullRequest ? [{ label: 'Copy Pull Request Link', run: actions.copyPullRequestLink }] : []),
    ...(pullRequest.branchKnown ? [{ label: 'Sync PR State', run: actions.checkPullRequestState }] : []),
  ]
  const open: MenuEntry[] = [
    { label: 'Open in VS Code', run: actions.openInVSCode },
    { label: 'Reveal in Finder', run: actions.reveal },
  ]
  const copy: MenuEntry[] = [
    { label: 'Copy Path', run: actions.copyPath },
    ...(pullRequest.branchKnown ? [{ label: 'Copy Branch Name', run: actions.copyBranchName }] : []),
  ]
  const state: MenuEntry[] = [
    ...idleEntries(actions, canMutate, isRunning, park),
    ...(canMutate ? [{ label: 'On Hold', checked: onHold, run: actions.toggleOnHold }] : []),
  ]
  return sections(
    [submenu('Open', open), submenu('Copy', copy), ...(gitHub.length > 0 ? [submenu('GitHub', gitHub)] : [])],
    [
      submenu('State', state),
      ...(canMutate ? [{ label: 'Work Status ▸', run: actions.openWorkStatusMenu }] : []),
    ],
    canMutate
      ? [
          { label: 'Rename…', run: actions.rename },
          { label: 'Settings…', run: actions.openSettings },
        ]
      : [],
    canMutate ? [{ label: 'Archive', danger: true, run: actions.archive }] : [],
  )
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
  newGroup: () => void,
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

/**
 * The statuses plus `None`, the current one checked — the same checked-list shape as
 * `groupMenuEntries`. `pick(null)` clears the status.
 */
export function workStatusMenuEntries(workspace: Workspace, pick: (status: WorkStatus | null) => void): MenuEntry[] {
  return [
    ...WORK_STATUSES.map(
      (status): MenuEntry => ({
        label: WORK_STATUS_LABEL[status],
        checked: workspace.workStatus === status,
        run: () => pick(status),
      }),
    ),
    'separator',
    { label: 'None', checked: workspace.workStatus === null, run: () => pick(null) },
  ]
}
