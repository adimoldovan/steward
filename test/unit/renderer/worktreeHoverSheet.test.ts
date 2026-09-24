import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkSummary,
  HOVER_SHEET_DELAY_MS,
  showWorktreeHoverSheet,
  worktreeHoverSheet,
  WorktreeHoverSheets,
  type WorktreeHoverDetails,
} from '../../../src/renderer/worktreeHoverSheet.ts'
import { countChecks, type PullRequestReviewer } from '../../../src/shared/worktreeCIStatus.ts'
import type { WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'

function pullRequest(overrides: Partial<WorktreePullRequest> = {}): WorktreePullRequest {
  return {
    number: 42,
    title: 'Add the dot',
    url: 'https://github.com/o/steward/pull/42',
    headRefName: 'fix-thing',
    state: 'OPEN',
    isDraft: false,
    author: { login: 'alice' },
    ...overrides,
  }
}

function details(overrides: Partial<WorktreeHoverDetails> = {}): WorktreeHoverDetails {
  return {
    name: 'fix-thing',
    branch: 'fix/the-thing',
    pullRequest: pullRequest(),
    checkCounts: null,
    reviewers: [],
    ...overrides,
  }
}

const text = (el: HTMLElement, selector: string): string | null => el.querySelector(selector)?.textContent ?? null
const texts = (el: HTMLElement, selector: string): string[] => [...el.querySelectorAll(selector)].map((node) => node.textContent ?? '')

describe('checkSummary', () => {
  it('reads a settled tally as a fraction', () => {
    expect(checkSummary(countChecks([]))).toBe('No checks')
    expect(checkSummary({ passed: 6, running: 0, failed: 0, total: 6 })).toBe('6/6 checks')
  })

  it('names each non-empty bucket while anything is unsettled', () => {
    expect(checkSummary({ passed: 3, running: 1, failed: 2, total: 6 })).toBe('2 failed · 1 running · 3 passed')
    expect(checkSummary({ passed: 0, running: 2, failed: 0, total: 2 })).toBe('2 running')
    expect(checkSummary({ passed: 5, running: 1, failed: 0, total: 6 })).toBe('1 running · 5 passed')
  })
})

describe('worktreeHoverSheet', () => {
  it('names the worktree, its branch and the pull request the issue asks for', () => {
    const el = worktreeHoverSheet(
      details({
        checkCounts: { passed: 6, running: 0, failed: 0, total: 6 },
        reviewers: [
          { login: 'bob', state: 'APPROVED' },
          { login: 'carol', state: 'PENDING' },
        ],
      }),
    )

    expect(text(el, '.worktree-sheet__name')).toBe('fix-thing')
    expect(text(el, '.worktree-sheet__branch')).toBe('fix/the-thing')
    expect(text(el, '.worktree-sheet__pr-number')).toBe('#42')
    expect(text(el, '.worktree-sheet__pr-title')).toBe('Add the dot')
    expect(text(el, '.worktree-sheet__author')).toBe('by alice')
    expect(texts(el, '.worktree-sheet__badge')).toEqual(['Open'])
    expect(text(el, '.worktree-sheet__checks')).toBe('6/6 checks')
    expect(texts(el, '.worktree-sheet__reviewer')).toEqual(['bobapproved', 'carolpending'])
  })

  // The card is `pointer-events: none`, so a `title` on a chip could never surface. The verdict has
  // to be written out, or a grey `circle-slash` is all a dismissed review ever says.
  it('writes each verdict out beside the login, not only as a glyph', () => {
    const reviewers: PullRequestReviewer[] = [
      { login: 'bob', state: 'APPROVED' },
      { login: 'carol', state: 'CHANGES_REQUESTED' },
      { login: 'dan', state: 'DISMISSED' },
      { login: 'eve', state: 'PENDING' },
    ]
    const el = worktreeHoverSheet(details({ reviewers }))

    expect(texts(el, '.worktree-sheet__reviewer-state')).toEqual(['approved', 'requested changes', 'dismissed', 'pending'])
    expect(el.querySelector('.worktree-sheet__reviewer')?.hasAttribute('title')).toBe(false)
  })

  it('tints each reviewer by their verdict', () => {
    const reviewers: PullRequestReviewer[] = [
      { login: 'bob', state: 'APPROVED' },
      { login: 'carol', state: 'CHANGES_REQUESTED' },
      { login: 'dan', state: 'DISMISSED' },
      { login: 'eve', state: 'PENDING' },
    ]
    const el = worktreeHoverSheet(details({ reviewers }))

    expect([...el.querySelectorAll('.worktree-sheet__reviewer-icon')].map((icon) => icon.className)).toEqual([
      'codicon codicon-check worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--APPROVED',
      'codicon codicon-request-changes worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--CHANGES_REQUESTED',
      'codicon codicon-circle-slash worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--DISMISSED',
      'codicon codicon-clock worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--PENDING',
    ])
  })

  // Draftness is a flag on an open PR, not a fourth state, so both words show.
  it('marks a draft beside its state, and keeps the settled states', () => {
    expect(texts(worktreeHoverSheet(details({ pullRequest: pullRequest({ isDraft: true }) })), '.worktree-sheet__badge')).toEqual(['Open', 'Draft'])
    expect(texts(worktreeHoverSheet(details({ pullRequest: pullRequest({ state: 'MERGED' }) })), '.worktree-sheet__badge')).toEqual(['Merged'])
    expect(texts(worktreeHoverSheet(details({ pullRequest: pullRequest({ state: 'CLOSED' }) })), '.worktree-sheet__badge')).toEqual(['Closed'])
  })

  it('says so when there is no pull request, and when the branch is not known yet', () => {
    const el = worktreeHoverSheet(details({ branch: null, pullRequest: null }))

    expect(text(el, '.worktree-sheet__branch')).toBe('No branch')
    expect(text(el, '.worktree-sheet__empty')).toBe('None')
    expect(el.querySelector('.worktree-sheet__pr-number')).toBeNull()
  })

  it('leaves out the check line until a poll lands, and the author of a ghost account', () => {
    const el = worktreeHoverSheet(details({ checkCounts: null, pullRequest: pullRequest({ author: null }) }))

    expect(el.querySelector('.worktree-sheet__checks')).toBeNull()
    expect(el.querySelector('.worktree-sheet__author')).toBeNull()
  })

  it('shows a PR with no checks at all as such', () => {
    expect(text(worktreeHoverSheet(details({ checkCounts: countChecks([]) })), '.worktree-sheet__checks')).toBe('No checks')
  })
})

describe('showWorktreeHoverSheet', () => {
  afterEach(() => {
    for (const el of document.querySelectorAll('.worktree-sheet')) el.remove()
  })

  it('mounts the card and takes it away again', () => {
    const anchor = document.createElement('div')
    document.body.append(anchor)

    const close = showWorktreeHoverSheet(details(), anchor)
    expect(document.querySelector('.worktree-sheet')).not.toBeNull()

    close()
    expect(document.querySelector('.worktree-sheet')).toBeNull()
    anchor.remove()
  })

  /**
   * The clamp had nothing holding it: happy-dom reports every `offsetWidth` as 0, and the e2e's
   * geometry check runs against a card that fits with room to spare, so deleting
   * `clampToViewport` from the call reddened neither. These two stub the sizes the layout engines
   * do not supply.
   */
  describe('placement', () => {
    const SIZE = ['offsetWidth', 'offsetHeight'] as const
    /** happy-dom defines these as own getters on the prototype, so they have to be put back rather
     *  than deleted: a deleted one reads `undefined`, which positions every later card at `NaNpx`. */
    const original = new Map(SIZE.map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)]))

    /** A row at `(right, top)`, and a card of a fixed size — neither of which happy-dom computes. */
    function placed(right: number, top: number, width = 320, height = 240): HTMLElement {
      const anchor = document.createElement('div')
      document.body.append(anchor)
      anchor.getBoundingClientRect = () => ({ right, top, left: right - 200, bottom: top + 28, width: 200, height: 28, x: right - 200, y: top, toJSON: () => ({}) })
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => width })
      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => height })
      showWorktreeHoverSheet(details(), anchor)
      return document.querySelector('.worktree-sheet')!
    }

    afterEach(() => {
      for (const [name, descriptor] of original) {
        if (descriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, name)
        else Object.defineProperty(HTMLElement.prototype, name, descriptor)
      }
      document.body.replaceChildren()
    })

    it('hangs the card off the row it belongs to, with a gap', () => {
      const el = placed(300, 120)

      expect(el.style.left).toBe('308px')
      expect(el.style.top).toBe('120px')
    })

    // A row near the window's right or bottom edge would otherwise push the card off it, where a
    // `position: fixed` element is simply unreachable.
    it('pulls the card back inside the window at either far edge', () => {
      const el = placed(window.innerWidth - 10, window.innerHeight - 40)

      expect(Number.parseFloat(el.style.left) + 320).toBeLessThanOrEqual(window.innerWidth)
      expect(Number.parseFloat(el.style.top) + 240).toBeLessThanOrEqual(window.innerHeight)
      expect(Number.parseFloat(el.style.left)).toBeGreaterThanOrEqual(0)
      expect(Number.parseFloat(el.style.top)).toBeGreaterThanOrEqual(0)
    })
  })

  /**
   * Declared after `placement` on purpose, and vitest runs them in order. Its stub is on
   * `HTMLElement.prototype`, so restoring it wrongly — deleting the accessor rather than putting
   * happy-dom's own back — leaves every later card measuring `undefined` and positioned at
   * `NaNpx`, which no assertion in this file would notice and every geometry assertion added
   * below would be unable to fail against.
   */
  it('leaves the prototype measurements as it found them', () => {
    expect(document.createElement('div').offsetWidth).toBe(0)
    expect(document.createElement('div').offsetHeight).toBe(0)
  })

  // `isOverlayOpen` gates the workspace command shortcuts and View ▸ Show Archived Worktrees. A
  // tooltip that registered as an overlay would disable both for as long as the pointer rested on
  // a row, so the card deliberately stays out of that machine.
  it('does not register as an overlay', async () => {
    const { isOverlayOpen } = await import('../../../src/renderer/overlay.ts')
    const anchor = document.createElement('div')
    document.body.append(anchor)

    const close = showWorktreeHoverSheet(details(), anchor)
    expect(isOverlayOpen()).toBe(false)

    close()
    anchor.remove()
  })
})

describe('WorktreeHoverSheets', () => {
  const anchor = (): HTMLElement => {
    const el = document.createElement('div')
    document.body.append(el)
    return el
  }

  /** A controller whose read always answers, over a row of its own. */
  function sheets(read: (id: string) => WorktreeHoverDetails | null = () => details()): WorktreeHoverSheets {
    return new WorktreeHoverSheets((id) => {
      const found = read(id)
      return found === null ? null : { details: found, anchor: anchor() }
    }, 3000)
  }

  const branch = (): string | null => document.querySelector('.worktree-sheet__branch')?.textContent ?? null

  afterEach(() => {
    vi.useRealTimers()
    document.body.replaceChildren()
  })

  // The user asked for three seconds so a sweep down the sidebar shows nothing at all. Both halves
  // are needed: every other test here passes 3000 explicitly, so the constructor's default was free
  // to drift to any value at all, and the constant alone says nothing about what reads it.
  it('waits the shipped three seconds, by default and not only by the constant', () => {
    expect(HOVER_SHEET_DELAY_MS).toBe(3000)

    vi.useFakeTimers()
    const controller = new WorktreeHoverSheets(() => ({ details: details(), anchor: anchor() }))

    controller.enter('w1')
    vi.advanceTimersByTime(2999)
    expect(document.querySelector('.worktree-sheet')).toBeNull()

    vi.advanceTimersByTime(1)
    expect(document.querySelector('.worktree-sheet')).not.toBeNull()
    controller.dispose()
  })

  it('shows nothing until the delay has passed', () => {
    vi.useFakeTimers()
    const controller = sheets()

    controller.enter('w1')
    vi.advanceTimersByTime(2999)
    expect(document.querySelector('.worktree-sheet')).toBeNull()

    vi.advanceTimersByTime(1)
    expect(document.querySelector('.worktree-sheet')).not.toBeNull()
    controller.dispose()
  })

  // Sweeping the pointer down the sidebar must show nothing at all: each row cancels the last
  // row's wait rather than adding a second one.
  it('re-arms rather than racing when the pointer moves to another row', () => {
    vi.useFakeTimers()
    const seen: string[] = []
    const controller = sheets((id) => {
      seen.push(id)
      return details()
    })

    controller.enter('w1')
    vi.advanceTimersByTime(2000)
    controller.enter('w2')
    vi.advanceTimersByTime(2000)
    expect(seen).toEqual([])

    vi.advanceTimersByTime(1000)
    expect(seen).toEqual(['w2'])
    expect(document.querySelectorAll('.worktree-sheet')).toHaveLength(1)
    controller.dispose()
  })

  // A `mouseover` fires for every child of a row the pointer crosses. Restarting the wait on each
  // one would mean the card never appeared while the pointer was moving inside a row at all. Keyed
  // on the worktree id, so a rebuild replacing the row's element mid-wait does not restart it
  // either — which the element-keyed version it replaced did.
  it('does not restart the wait for a repeat of the row it is already on', () => {
    vi.useFakeTimers()
    const controller = sheets()

    controller.enter('w1')
    vi.advanceTimersByTime(2000)
    controller.enter('w1')
    vi.advanceTimersByTime(1000)

    expect(document.querySelector('.worktree-sheet')).not.toBeNull()
    controller.dispose()
  })

  it('reads the details when the delay elapses, not when the hover started', () => {
    vi.useFakeTimers()
    let value: string | null = null
    const controller = sheets(() => details({ branch: value }))

    controller.enter('w1')
    value = 'landed/late'
    vi.advanceTimersByTime(3000)

    expect(branch()).toBe('landed/late')
    controller.dispose()
  })

  it('cancels a wait that has not fired, and closes a card that has', () => {
    vi.useFakeTimers()
    const controller = sheets()

    controller.enter('w1')
    controller.hide()
    vi.advanceTimersByTime(3000)
    expect(document.querySelector('.worktree-sheet')).toBeNull()

    // The positive control: the same gesture without the `hide` does open a card, so the assertion
    // above is not reading a timer that never fired.
    controller.enter('w1')
    vi.advanceTimersByTime(3000)
    expect(document.querySelector('.worktree-sheet')).not.toBeNull()
    controller.hide()
    expect(document.querySelector('.worktree-sheet')).toBeNull()
  })

  it('draws nothing for a worktree that has left the list during the wait', () => {
    vi.useFakeTimers()
    let gone = true
    const controller = sheets(() => (gone ? null : details()))

    controller.enter('w1')
    vi.advanceTimersByTime(3000)
    expect(document.querySelector('.worktree-sheet')).toBeNull()

    // The positive control: the timer did fire — the same wait against a read that answers draws.
    gone = false
    controller.hide()
    controller.enter('w1')
    vi.advanceTimersByTime(3000)
    expect(document.querySelector('.worktree-sheet')).not.toBeNull()
    controller.dispose()
  })

  /**
   * `refresh` is what the sidebar calls from every rebuild. Without it an open card would keep the
   * data it was drawn with and keep measuring against a row the reconcile had already replaced —
   * and a detached row measures as an all-zero rectangle, parking the card at the window's corner.
   */
  describe('refresh', () => {
    it('re-reads an open card, and re-anchors it onto the row the rebuild produced', () => {
      vi.useFakeTimers()
      let value = 'before'
      let row = anchor()
      const controller = new WorktreeHoverSheets(() => ({ details: details({ branch: value }), anchor: row }), 3000)

      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      expect(branch()).toBe('before')

      // What a rebuild does: the old row element goes, a new one takes its place.
      row.remove()
      row = anchor()
      value = 'after'
      controller.refresh()

      expect(branch()).toBe('after')
      expect(document.querySelectorAll('.worktree-sheet')).toHaveLength(1)
      controller.dispose()
    })

    /**
     * A refresh must not release the row. The pointer has not moved, so the next `mouseover` names
     * the worktree the card is already open on, and `enter` has to return early for it — otherwise
     * a CI poll or a terminal BEL would tear the card down and start the three seconds again under
     * a pointer sitting still.
     */
    it('keeps the card when the row it refreshed onto is hovered again', () => {
      vi.useFakeTimers()
      const controller = sheets()

      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      controller.refresh()

      // What the next `mouseover` on that row sends.
      controller.enter('w1')

      expect(document.querySelector('.worktree-sheet')).not.toBeNull()
      controller.dispose()
    })

    it('closes the card when the row it was drawn for has gone', () => {
      vi.useFakeTimers()
      let gone = false
      const controller = sheets(() => (gone ? null : details()))

      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      expect(document.querySelector('.worktree-sheet')).not.toBeNull()

      gone = true
      controller.refresh()

      expect(document.querySelector('.worktree-sheet')).toBeNull()
      controller.dispose()
    })

    it('does nothing at all with no card open', () => {
      vi.useFakeTimers()
      const read = vi.fn(() => ({ details: details(), anchor: anchor() }))
      const controller = new WorktreeHoverSheets(read, 3000)

      controller.enter('w1')
      controller.refresh()
      vi.advanceTimersByTime(2999)
      controller.refresh()

      expect(read).not.toHaveBeenCalled()
      expect(document.querySelector('.worktree-sheet')).toBeNull()

      // The positive control: the wait really was armed, so the two assertions above are about
      // `refresh` declining rather than about a timer that was never set.
      vi.advanceTimersByTime(1)
      expect(read).toHaveBeenCalledOnce()
      controller.dispose()
    })
  })

  it('arms and draws nothing once disposed, from either entry point', () => {
    vi.useFakeTimers()
    const controller = sheets()
    controller.dispose()

    controller.enter('w1')
    vi.advanceTimersByTime(3000)
    controller.refresh()

    expect(document.querySelector('.worktree-sheet')).toBeNull()
  })
})
