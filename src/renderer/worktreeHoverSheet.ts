import { clampToViewport } from './overlay.ts'
import { h } from './dom.ts'
import { ciStatusOf, type CheckCounts, type PullRequestReviewer, type ReviewerState, type WorktreeCIStatus } from '../shared/worktreeCIStatus.ts'
import { PULL_REQUEST_STATE_LABEL, type WorktreePullRequest } from '../shared/worktreePullRequest.ts'

/**
 * The details card a worktree row shows on a long hover (g-106): branch, pull request, author,
 * state, the check tally and the reviewers. Above them, what Claude last reported (g-121).
 *
 * It reads only what the sidebar already holds — the branch cache, the discovered PR and the CI
 * poll — and asks for nothing of its own. Hovering a row therefore costs no `gh` call, however many
 * rows the pointer crosses.
 */

/** Long enough that sweeping the pointer down the sidebar shows nothing at all. */
export const HOVER_SHEET_DELAY_MS = 1000

/** How long an open card outlives the pointer leaving it or its row — the time to cross the gap
 *  between the two, so the card can be reached to select its text. */
export const HOVER_SHEET_GRACE_MS = 300

/** How far the card sits from the row it belongs to, so the pointer never lands on its edge. */
const GAP_PX = 8

export interface WorktreeHoverDetails {
  /** The workspace's own name, which is *not* what a git worktree's row shows: its label is its
   *  branch, or its folder when there is none. The card sits beside the row, so repeating the label
   *  would say nothing — the name is the one piece of identity that row never carries. A plain
   *  worktree's row does show it, since its folder is its parent's. */
  readonly name: string
  /** What Claude last said it asks or does (g-121). It comes from terminal output: text only, never markup. */
  readonly claudeMessage: string | null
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
 * Written out beside each login rather than left to the glyph, which `circle-slash` in grey does
 * not say on its own.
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
  return h('div', { class: 'worktree-sheet__section', role: 'group', 'aria-label': label }, h('div', { class: 'worktree-sheet__label', 'aria-hidden': 'true' }, label), ...children)
}

function checksRow(counts: CheckCounts): HTMLElement {
  const status = ciStatusOf(counts)
  const icon = status === null ? null : h('i', { class: `codicon codicon-${CHECK_ICON[status]} worktree-sheet__check-icon worktree-sheet__check-icon--${status}` })
  return h('div', { class: 'worktree-sheet__checks', role: 'group', 'aria-label': 'Checks' }, icon, h('span', {}, checkSummary(counts)))
}

function reviewerChip(reviewer: PullRequestReviewer): HTMLElement {
  return h(
    'span',
    { class: 'worktree-sheet__reviewer', role: 'listitem' },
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
      : h('div', { class: 'worktree-sheet__reviewers', role: 'list' }, ...details.reviewers.map(reviewerChip)),
  )
}

/** The card itself, with no positioning of its own — `showWorktreeHoverSheet` places it. */
export function worktreeHoverSheet(details: WorktreeHoverDetails): HTMLElement {
  return h(
    'div',
    { class: 'worktree-sheet', role: 'tooltip' },
    h('div', { class: 'worktree-sheet__name', role: 'heading', 'aria-level': '2' }, details.name),
    details.claudeMessage === null ? null : section('Claude', h('div', { class: 'worktree-sheet__claude', role: 'definition' }, details.claudeMessage)),
    // The pull request ahead of the branch: once there is one, it is what the worktree is for.
    details.pullRequest === null
      ? section('Pull request', h('div', { class: 'worktree-sheet__empty', role: 'definition' }, 'None'))
      : pullRequestSection(details, details.pullRequest),
    section('Branch', h('div', { class: 'worktree-sheet__branch', role: 'definition' }, details.branch ?? 'No branch')),
  )
}

/**
 * Mounts the card by `anchor` (see `place`) and returns its closer. Measured after mounting rather than
 * guessed, because the height depends on how many reviewers and lines the PR has.
 *
 * Deliberately **not** `mountOverlay`: that registers with `isOverlayOpen`, which gates the
 * workspace command shortcuts and View ▸ Show Archived Worktrees. A passive tooltip that counted as
 * an overlay would silently disable both for as long as the pointer rested on a row. It takes no
 * Escape handler either — registered on top of a real modal's, it would swallow the key that modal
 * is waiting for. What takes it away is the pointer leaving both the row and the card, plus the
 * explicit closers in `sidebar.ts`: selecting a row or Home, opening the row menu, starting a row
 * drag, scrolling the sidebar, and disposing it.
 */
export function showWorktreeHoverSheet(
  details: WorktreeHoverDetails,
  anchor: HTMLElement,
  on: Partial<Record<'mouseenter' | 'mouseleave' | 'mousedown', () => void>> = {},
): () => void {
  const el = worktreeHoverSheet(details)
  for (const [type, listener] of Object.entries(on)) el.addEventListener(type, listener)
  // Dragging a selection off the card would start a native drag, which ends in `dragend` rather
  // than the `mouseup` a press waits for.
  el.addEventListener('dragstart', (event) => event.preventDefault())
  document.body.append(el)
  place(el, anchor.getBoundingClientRect())
  return () => el.remove()
}

/**
 * Beside the row when the card fits there. Otherwise below it, or above it, whichever fits — and
 * when neither does, on the roomier side with its height capped to that room, since the card
 * scrolls. A card clamped back over its own row would cover the row under the pointer, and it
 * takes the pointer, so it would also swallow clicks on the rows it covered.
 */
function place(el: HTMLElement, row: DOMRect): void {
  const width = el.offsetWidth
  let height = el.offsetHeight
  let x = row.right + GAP_PX
  let y = row.top
  if (x + width > window.innerWidth) {
    const below = window.innerHeight - row.bottom - GAP_PX
    const above = row.top - GAP_PX
    const useBelow = height <= below || (height > above && below >= above)
    const room = useBelow ? below : above
    if (height > room) {
      height = room
      el.style.maxHeight = `${String(room)}px`
    }
    x = row.left
    y = useBelow ? row.bottom + GAP_PX : row.top - GAP_PX - height
  }
  const { left, top } = clampToViewport(x, y, width, height)
  el.style.left = `${String(left)}px`
  el.style.top = `${String(top)}px`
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
   *  replaces the element, and keying on it restarted the wait for a row the pointer had
   *  never left. */
  private hoveredID: string | null = null
  private leaveTimer: ReturnType<typeof setTimeout> | null = null
  private overCard = false
  /** The worktree row under the pointer, as last reported, whatever the card is doing. What an
   *  open card hands over to when the grace period or a press ends. */
  private pointerRowID: string | null = null
  /** A press that started on the card, until its release. A text selection dragged past the
   *  card's edge crosses rows and leaves the card, and neither may take the card away mid-drag. */
  private pressed = false
  /** What had focus before a press on the card moved it to `<body>`, so a terminal or editor gets
   *  its keystrokes back when the card goes. */
  private focusBefore: HTMLElement | null = null

  constructor(
    private readonly read: (id: string) => WorktreeHoverRead | null,
    private readonly delayMs: number = HOVER_SHEET_DELAY_MS,
  ) {}

  /**
   * With a card open, another row does not replace it at once: the pointer crossing to the card at
   * an angle passes over the rows below, so the switch waits out the grace period, and reaching the
   * card cancels it.
   */
  enter(id: string): void {
    if (this.disposed) return
    this.pointerRowID = id
    if (this.pressed) return
    if (id === this.hoveredID) {
      this.cancelLeave()
      return
    }
    if (this.shownID !== null) {
      this.linger()
      return
    }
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
   * The one exception is a card the pointer is on or pressing: that one is only closed if its row
   * has gone, since a redraw would drop the selection being made in it.
   */
  refresh(): void {
    if (this.shownID === null) return
    if ((this.overCard || this.pressed) && this.read(this.shownID) !== null) return
    this.show(this.shownID)
  }

  /**
   * The pointer left the row or the card. A wait that has not fired is dropped at once;
   * an open card lingers for `HOVER_SHEET_GRACE_MS` so the pointer can cross from one to the other.
   */
  leave(): void {
    this.pointerRowID = null
    this.linger()
  }

  hide(): void {
    this.hoveredID = null
    this.shownID = null
    this.overCard = false
    this.pressed = false
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.cancelLeave()
    this.close?.()
    this.close = null
    if (this.focusBefore?.isConnected === true && (document.activeElement === null || document.activeElement === document.body)) this.focusBefore.focus()
    this.focusBefore = null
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
    // A row that answered `null` is released, not just closed: it can come back — the state
    // filter, a fold — under a pointer that never moved, and a retained id would make every later
    // `mouseover` on it the no-op `enter` returns early for.
    if (read === null) this.hide()
    else
      this.close = showWorktreeHoverSheet(read.details, read.anchor, {
        mouseenter: () => {
          this.overCard = true
          this.cancelLeave()
        },
        mouseleave: () => {
          this.overCard = false
          this.leave()
        },
        mousedown: () => {
          this.pressed = true
          const focused = document.activeElement
          if (focused instanceof HTMLElement && focused !== document.body) this.focusBefore ??= focused
          document.addEventListener('mouseup', () => this.release(), { once: true, capture: true })
        },
      })
  }

  /** The rows the drag crossed were ignored, so the row the button came up over is read now. */
  private release(): void {
    if (!this.pressed) return
    this.pressed = false
    if (this.overCard) return
    if (this.pointerRowID === null) this.linger()
    else this.enter(this.pointerRowID)
  }

  private linger(): void {
    if (this.pressed) return
    if (this.shownID === null) this.hide()
    else this.leaveTimer ??= setTimeout(() => this.settle(), HOVER_SHEET_GRACE_MS)
  }

  /** The grace period ran out off the card: close it, and arm the row the pointer is on, if any. */
  private settle(): void {
    const next = this.pointerRowID
    this.hide()
    if (next !== null) this.enter(next)
  }

  private cancelLeave(): void {
    if (this.leaveTimer !== null) clearTimeout(this.leaveTimer)
    this.leaveTimer = null
  }
}
