import { clampToViewport } from './overlay.ts'
import { h } from './dom.ts'
import { ciStatusOf, type CheckCounts, type PullRequestReviewer, type ReviewerState, type WorktreeCIStatus } from '../shared/worktreeCIStatus.ts'
import { PULL_REQUEST_STATE_LABEL, type WorktreePullRequest } from '../shared/worktreePullRequest.ts'

/**
 * The details card a worktree row shows on a long hover (g-106): branch, pull request, author,
 * state, the check tally and the reviewers.
 *
 * It reads only what the sidebar already holds — the branch cache, the discovered PR and the CI
 * poll — and asks for nothing of its own. Hovering a row therefore costs no `gh` call, however many
 * rows the pointer crosses.
 */

/** Long enough that sweeping the pointer down the sidebar shows nothing at all. */
export const HOVER_SHEET_DELAY_MS = 3000

/** How far the card sits from the row it belongs to, so the pointer never lands on its edge. */
const GAP_PX = 8

export interface WorktreeHoverDetails {
  /** The workspace's own name, which is *not* what the row shows: a row's label is its branch, or
   *  its folder when there is none. The card sits beside the row, so repeating the label would say
   *  nothing — the name is the one piece of identity the row never carries. */
  readonly name: string
  /** `null` before the branch cache answers, or for a worktree with no branch of its own. */
  readonly branch: string | null
  readonly pullRequest: WorktreePullRequest | null
  /** `null` until the CI poll for this worktree lands. */
  readonly checkCounts: CheckCounts | null
  readonly reviewers: readonly PullRequestReviewer[]
}

const CHECK_ICON: Readonly<Record<WorktreeCIStatus, string>> = {
  passed: 'check',
  running: 'sync',
  failed: 'error',
}

/** Exhaustive by type, deliberately: see `OPINIONATED` in `shared/worktreeCIStatus.ts`. */
const REVIEWER_ICON: Readonly<Record<ReviewerState, string>> = {
  APPROVED: 'check',
  CHANGES_REQUESTED: 'request-changes',
  DISMISSED: 'circle-slash',
  PENDING: 'clock',
}

/**
 * Written out beside each login rather than left to the glyph. The card is `pointer-events: none`,
 * so a `title` on anything inside it can never surface — a native tooltip is raised by hit-testing
 * the element under the pointer, and nothing here is hit-testable. That left the verdict carried by
 * an icon and a colour alone, which `circle-slash` in grey does not say.
 */
const REVIEWER_LABEL: Readonly<Record<ReviewerState, string>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'requested changes',
  DISMISSED: 'dismissed',
  PENDING: 'pending',
}

/**
 * A settled tally reads as a fraction, an unsettled one names each bucket. A zero bucket is left
 * out: "0 failed" beside a running job is noise, and its absence says the same thing.
 */
export function checkSummary(counts: CheckCounts): string {
  if (counts.total === 0) return 'No checks'
  if (counts.failed === 0 && counts.running === 0) return `${String(counts.passed)}/${String(counts.total)} checks`
  return [
    counts.failed > 0 ? `${String(counts.failed)} failed` : null,
    counts.running > 0 ? `${String(counts.running)} running` : null,
    counts.passed > 0 ? `${String(counts.passed)} passed` : null,
  ]
    .filter((part) => part !== null)
    .join(' · ')
}

function section(label: string, ...children: (Node | string | null)[]): HTMLElement {
  return h('div', { class: 'worktree-sheet__section' }, h('div', { class: 'worktree-sheet__label' }, label), ...children)
}

function checksRow(counts: CheckCounts): HTMLElement {
  const status = ciStatusOf(counts)
  const icon = status === null ? null : h('i', { class: `codicon codicon-${CHECK_ICON[status]} worktree-sheet__check-icon worktree-sheet__check-icon--${status}` })
  return h('div', { class: 'worktree-sheet__checks' }, icon, h('span', {}, checkSummary(counts)))
}

function reviewerChip(reviewer: PullRequestReviewer): HTMLElement {
  return h(
    'span',
    { class: 'worktree-sheet__reviewer' },
    h('i', { class: `codicon codicon-${REVIEWER_ICON[reviewer.state]} worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--${reviewer.state}` }),
    h('span', {}, reviewer.login),
    h('span', { class: 'worktree-sheet__reviewer-state' }, REVIEWER_LABEL[reviewer.state]),
  )
}

/**
 * `Draft` beside the state rather than in place of it: GitHub reports draftness as a flag on an
 * open PR, not as a fourth state, and a card that showed only "Draft" would lose the merged case.
 */
function stateBadges(pullRequest: WorktreePullRequest): HTMLElement[] {
  const state = pullRequest.state.toLowerCase()
  const badges = [h('span', { class: `worktree-sheet__badge worktree-sheet__badge--${state}` }, PULL_REQUEST_STATE_LABEL[pullRequest.state])]
  if (pullRequest.isDraft) badges.push(h('span', { class: 'worktree-sheet__badge worktree-sheet__badge--draft' }, 'Draft'))
  return badges
}

function pullRequestSection(details: WorktreeHoverDetails, pullRequest: WorktreePullRequest): HTMLElement {
  const author = pullRequest.author?.login ?? null
  return section(
    'Pull request',
    h(
      'div',
      { class: 'worktree-sheet__pr-head' },
      h('span', { class: 'worktree-sheet__pr-number' }, `#${String(pullRequest.number)}`),
      ...stateBadges(pullRequest),
    ),
    h('div', { class: 'worktree-sheet__pr-title' }, pullRequest.title),
    author === null ? null : h('div', { class: 'worktree-sheet__author' }, `by ${author}`),
    details.checkCounts === null ? null : checksRow(details.checkCounts),
    details.reviewers.length === 0
      ? null
      : h('div', { class: 'worktree-sheet__reviewers' }, ...details.reviewers.map(reviewerChip)),
  )
}

/** The card itself, with no positioning of its own — `showWorktreeHoverSheet` places it. */
export function worktreeHoverSheet(details: WorktreeHoverDetails): HTMLElement {
  return h(
    'div',
    { class: 'worktree-sheet', role: 'tooltip' },
    h('div', { class: 'worktree-sheet__name' }, details.name),
    section('Branch', h('div', { class: 'worktree-sheet__branch' }, details.branch ?? 'No branch')),
    details.pullRequest === null
      ? section('Pull request', h('div', { class: 'worktree-sheet__empty' }, 'None'))
      : pullRequestSection(details, details.pullRequest),
  )
}

/**
 * Mounts the card beside `anchor` and returns its closer. Measured after mounting rather than
 * guessed, because the height depends on how many reviewers and lines the PR has.
 *
 * Deliberately **not** `mountOverlay`: that registers with `isOverlayOpen`, which gates the
 * workspace command shortcuts and View ▸ Show Archived Worktrees. A passive tooltip that counted as
 * an overlay would silently disable both for as long as the pointer rested on a row. It takes no
 * Escape handler either — registered on top of a real modal's, it would swallow the key that modal
 * is waiting for. What takes it away is the pointer leaving the row, plus four explicit closers in
 * `sidebar.ts`: selecting a row, opening the row menu, scrolling the sidebar, and disposing it.
 *
 * `pointer-events: none` in the stylesheet: the card hangs over the panes and is read, never
 * clicked, so it must not sit between the pointer and what it covers. It also means there is no
 * enter/leave handoff between the row and the card to get wrong — the pointer moving onto the card
 * has left the row, and that is what closes it.
 */
export function showWorktreeHoverSheet(details: WorktreeHoverDetails, anchor: HTMLElement): () => void {
  const el = worktreeHoverSheet(details)
  document.body.append(el)
  const row = anchor.getBoundingClientRect()
  const { left, top } = clampToViewport(row.right + GAP_PX, row.top, el.offsetWidth, el.offsetHeight)
  el.style.left = `${String(left)}px`
  el.style.top = `${String(top)}px`
  return () => el.remove()
}

/** What the card draws, and the row it hangs off — both read at the moment they are used. */
export interface WorktreeHoverRead {
  readonly details: WorktreeHoverDetails
  readonly anchor: HTMLElement
}

/**
 * The open delay and the single open card, for the sidebar to drive from its rows' pointer events.
 * One controller for the whole list: moving from one row to the next re-arms the timer rather than
 * racing two of them, and only one card can ever be up.
 */
export class WorktreeHoverSheets {
  private timer: ReturnType<typeof setTimeout> | null = null
  private close: (() => void) | null = null
  private shownID: string | null = null
  private disposed = false
  /** The worktree the current wait or card belongs to, so a `mouseover` that merely crossed from
   *  one child of a row to another does not restart the delay — moving the pointer at all within a
   *  row would otherwise mean the card never appeared. The **id**, not the row element: a rebuild
   *  replaces the element, and keying on it restarted the three seconds for a row the pointer had
   *  never left. */
  private hoveredID: string | null = null

  constructor(
    private readonly read: (id: string) => WorktreeHoverRead | null,
    private readonly delayMs: number = HOVER_SHEET_DELAY_MS,
  ) {}

  enter(id: string): void {
    if (this.disposed || id === this.hoveredID) return
    this.hide()
    this.hoveredID = id
    this.timer = setTimeout(() => {
      this.timer = null
      this.show(id)
    }, this.delayMs)
  }

  /**
   * Re-reads an open card. The sidebar calls this from every rebuild, which is the only moment the
   * row under the card can be replaced or taken away: `showWorktreeHoverSheet` measures the row, and
   * a **detached** element reports an all-zero rectangle, which would park the card in the window's
   * top-left corner. A rebuild also lands new branch, PR and CI data, and archives, removes and
   * filters rows away — so a card that never re-read would go on describing a row that is gone.
   *
   * A no-op with nothing open, which is what it is on almost every rebuild. With one open it
   * rebuilds the card's element outright rather than diffing it — a card is up only while the
   * pointer is resting, and a memo over its contents would be more code than the append it saves.
   */
  refresh(): void {
    if (this.shownID !== null) this.show(this.shownID)
  }

  hide(): void {
    this.hoveredID = null
    this.shownID = null
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.close?.()
    this.close = null
  }

  dispose(): void {
    this.hide()
    this.disposed = true
  }

  /**
   * Reading at this moment, not at hover time, is what keeps the card current — a poll that lands
   * during the wait is the one shown. `null` means the row has gone: nothing to draw, so nothing is.
   *
   * Guarded rather than trusting `dispose`'s ordering: both `enter` and `refresh` reach the card
   * through here, so this is the one place that has to refuse after teardown.
   */
  private show(id: string): void {
    if (this.disposed) return
    const read = this.read(id)
    this.close?.()
    this.close = null
    this.shownID = read === null ? null : id
    // A row that answered `null` is released, not just closed: it can come back — the active-only
    // filter, a fold — under a pointer that never moved, and a retained id would make every later
    // `mouseover` on it the no-op `enter` returns early for.
    if (read === null) this.hoveredID = null
    else this.close = showWorktreeHoverSheet(read.details, read.anchor)
  }
}
