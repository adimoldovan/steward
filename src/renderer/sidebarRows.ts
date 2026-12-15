import { h, onEnterOrSpace, onlyMouse, type View } from './dom.ts'
import type { AutoPullStatus } from '../shared/autoPull.ts'
import type { SidebarItem } from '../shared/sidebarItems.ts'
import { WORK_STATUS_ICON, WORK_STATUS_LABEL, type NameStyle } from '../shared/status.ts'
import type { WorkStatus } from '../shared/workspace.ts'
import type { PullRequestApproval, WorktreeCIStatus } from '../shared/worktreeCIStatus.ts'
import { worktreeLabels } from '../shared/worktreeLabels.ts'
import { pullRequestBadgeLabel, type WorktreePullRequest } from '../shared/worktreePullRequest.ts'

// The Git logomark by Jason Long, CC BY 3.0 (git-scm.com/downloads/logos).
const GIT_LOGO_PATH =
  'M90.156 41.965 50.036 1.848a5.918 5.918 0 0 0-8.372 0l-8.328 8.332 10.566 10.566a7.03 7.03 0 0 1 7.23 1.684 7.034 7.034 0 0 1 1.669 7.277l10.187 10.184a7.028 7.028 0 0 1 7.278 1.672 7.04 7.04 0 0 1 0 9.957 7.05 7.05 0 0 1-9.965 0 7.044 7.044 0 0 1-1.528-7.66l-9.5-9.497V59.36a7.04 7.04 0 0 1 1.86 11.29 7.04 7.04 0 0 1-9.957 0 7.04 7.04 0 0 1 0-9.958 7.06 7.06 0 0 1 2.304-1.539V33.926a7.049 7.049 0 0 1-3.82-9.234L29.242 14.272 1.73 41.777a5.925 5.925 0 0 0 0 8.371L41.852 90.27a5.925 5.925 0 0 0 8.37 0l39.934-39.934a5.925 5.925 0 0 0 0-8.371'

function gitLogo(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('class', 'sidebar-git-badge')
  svg.setAttribute('viewBox', '0 0 92 92')
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', 'Git repository')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', GIT_LOGO_PATH)
  svg.append(path)
  return svg
}

/**
 * The row's work-status marker (f-199): a small tinted glyph, not a name color — a third
 * name color would collide with the running/attention channel `nameStyle` already owns. `null` for
 * no status, so `h`'s child filter drops it outright rather than rendering an empty node.
 */
function workStatusBadge(status: WorkStatus | null): HTMLElement | null {
  if (status === null) return null
  return h('i', {
    class: `codicon codicon-${WORK_STATUS_ICON[status]} sidebar-work-status-badge sidebar-work-status-badge--${status}`,
    role: 'img',
    title: WORK_STATUS_LABEL[status],
    'aria-label': WORK_STATUS_LABEL[status],
  })
}

function permanentBadge(permanent: boolean): HTMLElement | null {
  if (!permanent) return null
  return h('i', {
    class: 'codicon codicon-pinned sidebar-permanent-badge',
    role: 'img',
    title: 'Permanent',
    'aria-label': 'Permanent',
  })
}

/**
 * Auto-pull's passive marker (f-171, `AutoPullStatusIndicator`), beside the name: a spinning sync
 * glyph while a pull runs, a warning carrying git's own message in its tooltip after one fails, and
 * nothing when idle. Never an alert — a persistently failing pull is surfaced here instead of
 * leaving the user believing the branch is current.
 */
function autoPullBadge(status: AutoPullStatus | null): HTMLElement | null {
  if (status === null) return null
  if (status.kind === 'inProgress') {
    return h('i', {
      class: 'codicon codicon-sync codicon-modifier-spin sidebar-auto-pull-badge',
      role: 'img',
      title: 'Auto-pulling this branch from origin…',
      'aria-label': 'Auto-pull in progress',
    })
  }
  return h('i', {
    class: 'codicon codicon-warning sidebar-auto-pull-badge sidebar-auto-pull-badge--failed',
    role: 'img',
    title: status.message,
    'aria-label': `Auto-pull failed: ${status.message}`,
  })
}

/**
 * A new stamp makes the avatar a new resource, so every app start fetches it afresh instead of
 * reading Chromium's disk cache — a cache bust, not a revalidation: there is no 304. Fixed for the
 * window's life, so a row rebuild never refetches a URL that loaded.
 */
const LAUNCH_STAMP = Date.now()

/**
 * URLs whose image failed. A row is rebuilt on every selection, branch, PR and work-status change,
 * and the row key carries the URL, so without this a 404 — which Chromium does not serve from the
 * memory cache the way it serves a 200 — was re-requested on each rebuild for the window's life.
 * Module-level rather than per-row for the same reason: the row it failed on is already gone.
 *
 * Emptied when the network comes back, because `error` cannot tell a 404 from a dead connection: a
 * launch on sleeping wifi or before the VPN is up would otherwise write off every avatar until the
 * app restarts. Clearing it asks for nothing on its own — the next row rebuild does, which selection
 * and branch churn make frequent. `LAUNCH_STAMP` holds, so the retry asks for the same URL.
 */
const deadAvatarURLs = new Set<string>()

window.addEventListener('online', () => deadAvatarURLs.clear())

/**
 * A GitHub avatar: the workspace's owner logo, or a pull request author's picture. `null` asks
 * for nothing. A failed load (offline, a 404 from a host that serves no avatar, a remote that
 * isn't GitHub at all) removes the element.
 *
 * The logo is drawn in place of the `data-initial` letter that `sidebar.css` renders when no image
 * is there, one box in both sidebar states. When the logo is removed, the `:has()` rule gives the
 * row back its letter with no state to keep in sync.
 *
 * `referrerpolicy` because the avatar's host has no business knowing where the request came from,
 * and `alt=""` because the row's name and `title` already say which workspace this is — a logo is
 * decoration, and naming it again would only make a screen reader repeat itself. The same holds
 * for an author's picture: the span's `aria-label` names the author.
 */
function githubAvatar(url: string | null, className = 'sidebar-logo'): HTMLElement | null {
  if (url === null || deadAvatarURLs.has(url)) return null
  const img = h('img', {
    class: className,
    src: `${url}?size=48&stamp=${LAUNCH_STAMP}`,
    alt: '',
    referrerpolicy: 'no-referrer',
    // An image drags by itself by default, so the row would move under a picture of the avatar alone.
    draggable: 'false',
    onError: () => {
      deadAvatarURLs.add(url)
      img.remove()
    },
  })
  return img
}

function basicView(el: HTMLElement): View {
  return { el, dispose: () => el.remove() }
}

/** The worktree's own directory leaf — the label's fallback when the branch is unknown. */
function directoryName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  return slash === -1 ? trimmed : trimmed.slice(slash + 1)
}

export interface GroupHeaderOptions {
  collapsed: boolean
  needsAttention: boolean
  /** Off entirely when reordering is refused; the handlers live on the list, not the row. */
  draggable: boolean
  onToggle: () => void
}

export function groupHeaderRow(
  item: Extract<SidebarItem, { kind: 'group' }>,
  options: GroupHeaderOptions,
): View {
  const style: NameStyle = options.needsAttention ? 'attention' : 'idle'
  const label = `${item.name} (${String(item.shownCount)})`
  const el = h(
    'div',
    {
      class: 'sidebar-row sidebar-row--group',
      title: label,
      draggable: options.draggable,
      role: 'button',
      'data-kind': 'group',
      tabindex: 0,
      'aria-expanded': String(!options.collapsed),
      onClick: options.onToggle,
      onKeydown: onEnterOrSpace(options.onToggle),
    },
    h('i', { class: `codicon codicon-chevron-${options.collapsed ? 'right' : 'down'} sidebar-row__icon` }),
    h('span', { class: `sidebar-row__label name-${style}`, 'data-state': style }, label),
  )
  return basicView(el)
}

export interface OnHoldHeaderOptions {
  open: boolean
  onToggle: () => void
}

export function onHoldHeaderRow(
  item: Extract<SidebarItem, { kind: 'onHold' }>,
  options: OnHoldHeaderOptions,
): View {
  const style: NameStyle = item.needsAttention ? 'attention' : 'idle'
  const label = `On Hold (${String(item.count)})`
  const el = h(
    'div',
    {
      class: 'sidebar-row sidebar-row--on-hold',
      title: label,
      role: 'button',
      'data-kind': 'onHold',
      tabindex: 0,
      'aria-expanded': String(options.open),
      onClick: options.onToggle,
      onKeydown: onEnterOrSpace(options.onToggle),
    },
    h('i', { class: `codicon codicon-chevron-${options.open ? 'down' : 'right'} sidebar-row__icon` }),
    h('span', { class: `sidebar-row__label name-${style}`, 'data-state': style }, label),
  )
  return basicView(el)
}

/**
 * The leading chevron that folds this workspace's worktree rows away. `null` when there are none:
 * nothing to fold means no affordance, the same rule the "+" follows below. A button of its own
 * rather than the whole row — the row still selects — so the click has to stop there.
 */
function foldControl(
  item: Extract<SidebarItem, { kind: 'workspace' }>,
  options: WorkspaceRowOptions,
): HTMLElement | null {
  if (item.worktreeCount === 0) return null
  const what = `${String(item.worktreeCount)} worktree${item.worktreeCount === 1 ? '' : 's'}`
  return h(
    'button',
    {
      class: `sidebar-fold${item.hiddenAttention ? ' sidebar-fold--attention' : ''}`,
      type: 'button',
      'aria-label': options.folded ? `Show ${what}` : `Hide ${what}`,
      'aria-expanded': String(!options.folded),
      title: options.folded ? `Show ${what}` : `Hide ${what}`,
      onClick: (event: Event) => {
        event.stopPropagation()
        options.onToggleFold()
      },
    },
    h('i', { class: `codicon codicon-chevron-${options.folded ? 'right' : 'down'}` }),
  )
}

/** `null` — not a disabled button — while the row can't host a worktree, so no affordance is
 *  shown for one. */
function addWorktreeControl(isGitRepo: boolean, onAddWorktree: ((shiftHeld: boolean) => void) | null, isCreating: boolean): HTMLElement | null {
  if (onAddWorktree === null) return null
  if (isCreating) return h('span', { class: 'sidebar-add-worktree-spinner', role: 'progressbar', 'aria-label': 'Creating worktree' })
  const title = isGitRepo
    ? 'Create a git worktree of this repository (hold ⇧ to skip the picker and make a blank one)'
    : 'Create a parallel worktree that shares this folder — its own terminal, files, and browser (hold ⇧ to skip the picker and make a randomly named one)'
  return h(
    'button',
    {
      class: 'sidebar-add-worktree',
      type: 'button',
      'aria-label': 'Add worktree',
      title,
      // Without `stopPropagation` the click both adds a worktree and selects the row, reordering
      // panes underneath the user.
      onClick: (event: Event) => {
        event.stopPropagation()
        onAddWorktree((event as MouseEvent).shiftKey)
      },
    },
    h('i', { class: 'codicon codicon-add' }),
  )
}

export interface WorkspaceRowOptions {
  selected: boolean
  /** Off entirely when reordering is refused; the handlers live on the list, not the row. */
  draggable: boolean
  isGitRepo: boolean
  style: NameStyle
  onSelect: () => void
  onContextMenu: (event: MouseEvent) => void
  /** `shiftHeld` read from the click event, not stored. `null` hides the button outright. */
  onAddWorktree: ((shiftHeld: boolean) => void) | null
  /** While true, a spinner takes the button's place — the Swift app swaps in a `ProgressView`, not a
   *  disabled button. */
  isCreatingWorktree: boolean
  /** This workspace's auto-pull state, or `null` for nothing to show. */
  autoPullStatus: AutoPullStatus | null
  /** This workspace's GitHub owner avatar URL, or `null` for none — the row shows the initial then. */
  logoURL: string | null
  /** Whether this workspace's worktree rows are folded away. How many there are, and whether a
   *  hidden one needs attention, come off the item — one source for each. */
  folded: boolean
  onToggleFold: () => void
}

export function workspaceRow(
  item: Extract<SidebarItem, { kind: 'workspace' }>,
  options: WorkspaceRowOptions,
): View {
  const el = h(
    'div',
    {
      class: `sidebar-row sidebar-row--workspace${options.selected ? ' sidebar-row--selected' : ''}`,
      'aria-current': options.selected ? 'true' : null,
      // The letter the box falls back to when there is no logo, in both sidebar states. A worktree
      // has no box: it shows its own icon in the rail and nothing in the expanded sidebar.
      'data-initial': [...item.workspace.name.trim()].at(0)?.toUpperCase() ?? '•',
      // The path is no longer drawn on the row, so the tooltip is where it is read.
      title: `${item.workspace.name}\n${item.workspace.displayPath ?? item.workspace.path}`,
      draggable: options.draggable,
      role: 'button',
      'data-kind': 'workspace',
      tabindex: 0,
      onClick: options.onSelect,
      onKeydown: onEnterOrSpace(options.onSelect),
      onContextmenu: onlyMouse(options.onContextMenu),
    },
    githubAvatar(options.logoURL),
    // One column beside the logo: a flattened row would stack the logo above the name.
    h(
      'div',
      { class: 'sidebar-row__text' },
      h(
        'div',
        { class: 'sidebar-row__main' },
        foldControl(item, options),
        h('span', { class: `sidebar-name name-${options.style}`, 'data-state': options.style }, item.workspace.name),
        autoPullBadge(options.autoPullStatus),
        workStatusBadge(item.workspace.workStatus),
        options.isGitRepo ? gitLogo() : null,
        addWorktreeControl(options.isGitRepo, options.onAddWorktree, options.isCreatingWorktree),
      ),
    ),
  )
  return basicView(el)
}

export interface WorktreeRowOptions {
  selected: boolean
  /** Off entirely when reordering is refused; the handlers live on the list, not the row. */
  draggable: boolean
  style: NameStyle
  /** The worktree's checked-out branch, from the branch cache — `null` before the first refresh
   *  lands, or when the cache holds no answer for this id (a plain worktree, one git couldn't read). */
  branch: string | null
  /** A flow is in flight for this worktree — its archive's dirty check, or a permanent delete.
   *  A trailing spinner, matching the "+"'s. */
  busy: boolean
  /** This worktree's auto-pull state, or `null` for nothing to show. */
  autoPullStatus: AutoPullStatus | null
  /** The PR the row shows — the poll's when there is one, else discovery's. `null` for no PR line. */
  pullRequest: WorktreePullRequest | null
  /** Only ever from the poll. The badge wins over it. */
  ciStatus: WorktreeCIStatus | null
  approval: PullRequestApproval | null
  /** Check PR State is running for this worktree. */
  rechecking: boolean
  onSelect: () => void
  onContextMenu: (event: MouseEvent) => void
}

const CI_LABEL: Readonly<Record<WorktreeCIStatus, string>> = {
  passed: 'CI passed',
  running: 'CI running',
  failed: 'CI failed',
}

const APPROVAL_LABEL: Readonly<Record<PullRequestApproval, string>> = {
  byViewer: 'You approved this pull request',
  ofViewersPullRequest: 'Your pull request is approved',
}

function pullRequestBadge(pullRequest: WorktreePullRequest): HTMLElement | null {
  const badge = pullRequestBadgeLabel(pullRequest.state)
  if (badge === null) return null
  return h('span', { class: `sidebar-pr-badge sidebar-pr-badge--${pullRequest.state.toLowerCase()}` }, badge)
}

/** The branch icon, or the PR icon tinted by CI. Badge XOR tint: a settled PR's badge is the terminal fact about it. */
function worktreeIcon(
  plainWorktree: boolean | undefined,
  pullRequest: WorktreePullRequest | null,
  ciStatus: WorktreeCIStatus | null,
): HTMLElement {
  if (plainWorktree) return h('i', { class: 'codicon codicon-files sidebar-row__icon' })
  if (pullRequest === null) return h('i', { class: 'codicon codicon-git-branch sidebar-row__icon' })
  const status = pullRequestBadgeLabel(pullRequest.state) === null ? ciStatus : null
  if (status === null) return h('i', { class: 'codicon codicon-git-pull-request sidebar-row__icon' })
  return h('i', {
    class: `codicon codicon-git-pull-request sidebar-row__icon sidebar-ci-icon--${status}`,
    role: 'img',
    title: CI_LABEL[status],
    'aria-label': CI_LABEL[status],
  })
}

function approvalBadge(approval: PullRequestApproval | null): HTMLElement | null {
  if (approval === null) return null
  return h('i', {
    class: `codicon codicon-verified-filled sidebar-approval-badge sidebar-approval-badge--${approval}`,
    role: 'img',
    title: APPROVAL_LABEL[approval],
    'aria-label': APPROVAL_LABEL[approval],
  })
}

/** GitHub serves `https://<host>/<login>.png` on github.com and on Enterprise hosts alike. */
function authorAvatarURL(pullRequest: WorktreePullRequest | null): string | null {
  const login = pullRequest?.author?.login
  const parsed = pullRequest === null ? null : URL.parse(pullRequest.url)
  return login === undefined || parsed?.protocol !== 'https:' ? null : `${parsed.origin}/${encodeURIComponent(login)}.png`
}

export function worktreeRow(
  item: Extract<SidebarItem, { kind: 'worktree' }>,
  options: WorktreeRowOptions,
): View {
  const pr = options.pullRequest
  const labels = worktreeLabels({
    branch: options.branch,
    // A plain worktree shares its parent's folder, or one inside it, so the folder does not name it.
    directory: item.workspace.plainWorktree ? item.workspace.name : directoryName(item.workspace.path),
    pullRequestNumber: pr?.number ?? null,
    pullRequestTitle: pr?.title ?? null,
    pullRequestAuthor: pr?.author?.login ?? null,
  })
  const pullRequestLine =
    pr === null
      ? null
      : h(
          'div',
          { class: 'sidebar-row__pr' },
          pullRequestBadge(pr),
          h('span', { class: `sidebar-pr-number name-${options.style}`, 'data-state': options.style }, labels.pullRequest),
          labels.pullRequestTitle !== null ? h('span', { class: 'sidebar-pr-title' }, labels.pullRequestTitle) : null,
        )
  const author = labels.pullRequestAuthor
  const caption =
    labels.secondary === null && author === null
      ? null
      : h(
          'div',
          { class: 'sidebar-row__secondary' },
          // The worktree's directory, shown only when it no longer matches the branch: a `git branch -m`
          // moves the label off the folder, and this caption is what keeps the folder findable from here.
          labels.secondary !== null ? h('span', { class: 'sidebar-row__directory' }, labels.secondary) : null,
          labels.secondary !== null && author !== null
            ? h('span', { class: 'sidebar-caption-separator', 'aria-hidden': 'true' }, ' · ')
            : null,
          author !== null
            ? h(
                'span',
                { class: 'sidebar-pr-author', title: `Pull request opened by ${author}`, 'aria-label': `Opened by ${author}` },
                githubAvatar(authorAvatarURL(pr), 'sidebar-pr-avatar'),
                author,
              )
            : null,
        )
  // The `title` stays, even though the hover sheet (`worktreeHoverSheet.ts`) says all of this and
  // more: in the collapsed rail the name is not rendered at all, so it is the only thing that
  // identifies the row there — and it is what a screen reader reads, which the sheet is not.
  const el = h(
    'div',
    {
      class: `sidebar-row sidebar-row--worktree${options.selected ? ' sidebar-row--selected' : ''}`,
      'aria-current': options.selected ? 'true' : null,
      title: labels.primary,
      draggable: options.draggable,
      role: 'button',
      'data-kind': 'worktree',
      tabindex: 0,
      onClick: options.onSelect,
      onKeydown: onEnterOrSpace(options.onSelect),
      onContextmenu: onlyMouse(options.onContextMenu),
    },
    pullRequestLine,
    h(
      'div',
      { class: 'sidebar-row__main' },
      worktreeIcon(item.workspace.plainWorktree, pr, options.ciStatus),
      h('span', { class: `sidebar-name name-${options.style}`, 'data-state': options.style }, labels.primary),
      permanentBadge(item.workspace.permanent),
      autoPullBadge(options.autoPullStatus),
      approvalBadge(options.approval),
      // My own approval discharges the reminder; an approval of my own PR does not.
      options.approval === 'byViewer' ? null : workStatusBadge(item.workspace.workStatus),
      options.rechecking && !options.busy
        ? h('span', {
            class: 'sidebar-row-spinner sidebar-pr-recheck-spinner',
            role: 'progressbar',
            title: 'Checking pull request state…',
            'aria-label': 'Checking pull request state…',
          })
        : null,
      options.busy ? h('span', { class: 'sidebar-row-spinner', role: 'progressbar', 'aria-label': 'Working' }) : null,
    ),
    caption,
  )
  return basicView(el)
}
