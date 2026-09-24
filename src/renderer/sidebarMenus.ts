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
/** `parentParked`: the row is parked through its root, so only the root's own menu can unpark it. */
export type ParkState = 'unparked' | 'parked' | 'parentParked'

export interface RowMenuActions {
  readonly rename: (event: MouseEvent) => void
  readonly openGroupMenu: (event: MouseEvent) => void
  readonly openWorkStatusMenu: (event: MouseEvent) => void
  readonly openSettings: (event: MouseEvent) => void
  readonly copyPath: () => void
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
}

/** What a worktree row's PR items are built from: the PR the row shows, and whether its branch is known. */
export interface WorktreePullRequestMenu {
  readonly pullRequestNumber: number | null
  readonly branchKnown: boolean
}

/**
 * The three "jump out to another app" actions, beside Reveal in Finder. All read-only, so they
 * show regardless of `canMutate`; `Open on GitHub` alone is further gated on the row being a git
 * repo.
 */
function externalAppEntries(actions: RowMenuActions, isGitRepo: boolean): MenuEntry[] {
  const openOnGitHub: MenuEntry[] = isGitRepo ? [{ label: 'Open on GitHub', run: actions.openOnGitHub }] : []
  return [
    ...openOnGitHub,
    { label: 'Open in VS Code', run: actions.openInVSCode },
    { label: 'Open in iTerm2', run: actions.openInITerm },
    'separator',
  ]
}

/**
 * First in both menus. Set to Idle writes no config, so `canMutate` does not gate it; a workspace
 * that is not running has nothing to stop, so the item is disabled there. Park writes the config,
 * so it is gated, and stops the workspace too: parked is idle and set aside.
 */
function setToIdleEntries(actions: RowMenuActions, canMutate: boolean, isRunning: boolean, park: ParkState): MenuEntry[] {
  const parkEntries: MenuEntry[] = canMutate
    ? [{ label: park === 'unparked' ? 'Park' : 'Unpark', disabled: park === 'parentParked', run: actions.togglePark }]
    : []
  return [{ label: 'Set to Idle', disabled: !isRunning, run: actions.setToIdle }, ...parkEntries, 'separator']
}

export function workspaceMenuEntries(
  actions: RowMenuActions,
  canMutate: boolean,
  isGitRepo: boolean,
  isRunning: boolean,
  park: ParkState,
): MenuEntry[] {
  const head: MenuEntry[] = canMutate
    ? [
        { label: 'Rename…', run: actions.rename },
        { label: 'Group ▸', run: actions.openGroupMenu },
        { label: 'Work Status ▸', run: actions.openWorkStatusMenu },
        { label: 'Settings…', run: actions.openSettings },
        'separator',
      ]
    : []
  const tail: MenuEntry[] = canMutate
    ? ['separator', { label: 'Remove from StewardX…', run: actions.remove }]
    : []
  return [
    ...setToIdleEntries(actions, canMutate, isRunning, park),
    ...head,
    ...externalAppEntries(actions, isGitRepo),
    { label: 'Copy Path', run: actions.copyPath },
    { label: 'Reveal in Finder', run: actions.reveal },
    ...tail,
  ]
}

/**
 * No Group (worktrees are not grouped) and no Remove — a worktree's only way out is Archive. The PR
 * items are read-only, so `canMutate` does not gate them: the two link items sit ahead of Open on
 * GitHub, and Check PR State in a section of its own after the external apps.
 */
export function worktreeMenuEntries(
  actions: RowMenuActions,
  canMutate: boolean,
  isGitRepo: boolean,
  pullRequest: WorktreePullRequestMenu,
  isRunning: boolean,
  park: ParkState,
): MenuEntry[] {
  const pullRequestLinks: MenuEntry[] =
    pullRequest.pullRequestNumber === null
      ? []
      : [
          { label: `Open Pull Request #${pullRequest.pullRequestNumber}`, run: actions.openPullRequest },
          { label: 'Copy Pull Request Link', run: actions.copyPullRequestLink },
        ]
  const checkState: MenuEntry[] = pullRequest.branchKnown
    ? [{ label: 'Check PR State', run: actions.checkPullRequestState }, 'separator']
    : []
  const tail: MenuEntry[] = canMutate
    ? [
        'separator',
        { label: 'Rename…', run: actions.rename },
        { label: 'Work Status ▸', run: actions.openWorkStatusMenu },
        { label: 'Settings…', run: actions.openSettings },
        'separator',
        // Plain, not destructive: archiving is reversible and must not read as dangerous.
        // Only a git worktree with uncommitted changes asks first.
        { label: 'Archive', run: actions.archive },
      ]
    : []
  return [
    ...setToIdleEntries(actions, canMutate, isRunning, park),
    ...pullRequestLinks,
    ...externalAppEntries(actions, isGitRepo),
    ...checkState,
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
