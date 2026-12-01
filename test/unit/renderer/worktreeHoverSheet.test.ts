import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkSummary,
  HOVER_SHEET_DELAY_MS,
  HOVER_SHEET_GRACE_MS,
  showWorktreeHoverSheet,
  worktreeHoverSheet,
  WorktreeHoverSheets,
  type WorktreeHoverDetails,
} from '../../../src/renderer/worktreeHoverSheet.ts'
import { countChecks, type PullRequestReviewer } from '../../../src/shared/worktreeCIStatus.ts'
import type { WorktreePullRequest } from '../../../src/shared/worktreePullRequest.ts'
import { getByRole, getByText, queryAllByRole, queryAllByText, queryByRole, queryByText } from '../helpers/query.ts'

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
    claudeMessage: null,
    branch: 'fix/the-thing',
    pullRequest: pullRequest(),
    checkCounts: null,
    reviewers: [],
    ...overrides,
  }
}

/** The value under one of the card's labelled sections, or `null` when the card has no such section. */
function field(root: ParentNode, label: string): string | null {
  const group = queryByRole(root, 'group', { name: label })
  return group === null ? null : (queryByRole(group, 'definition')?.textContent ?? null)
}
const textOf = (el: HTMLElement | null): string | null => el?.textContent ?? null
const BADGE = /^(Open|Draft|Merged|Closed)$/
const VERDICT = /^(approved|requested changes|dismissed|pending)$/
const badges = (el: HTMLElement): string[] => queryAllByText(el, BADGE).map((node) => node.textContent ?? '')
const card = (): HTMLElement | null => queryByRole(document.body, 'tooltip')
const cards = (): HTMLElement[] => queryAllByRole(document.body, 'tooltip')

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
  it('names each section once: the visible label is hidden from screen readers', () => {
    const branch = getByRole(worktreeHoverSheet(details()), 'group', { name: 'Branch' })
    expect(getByText(branch, 'Branch').getAttribute('aria-hidden')).toBe('true')
  })

  it('gives the name heading a level', () => {
    expect(getByRole(worktreeHoverSheet(details()), 'heading').getAttribute('aria-level')).toBe('2')
  })

  it('puts the pull request ahead of the branch', () => {
    const el = worktreeHoverSheet(details())
    expect(queryAllByRole(el, 'group').map((group) => group.getAttribute('aria-label')).filter((label) => label !== 'Checks')).toEqual(['Pull request', 'Branch'])
  })

  it('shows what Claude reported as text, and no Claude section without it', () => {
    const el = worktreeHoverSheet(details({ claudeMessage: 'answer: <img src=x onerror=alert(1)> red or blue?' }))
    expect(field(el, 'Claude')).toBe('answer: <img src=x onerror=alert(1)> red or blue?')
    expect(el.querySelector('img')).toBeNull()
    expect(field(worktreeHoverSheet(details()), 'Claude')).toBeNull()
  })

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

    expect(getByRole(el, 'heading').textContent).toBe('fix-thing')
    expect(field(el, 'Branch')).toBe('fix/the-thing')
    expect(textOf(queryByText(el, /^#\d+$/))).toBe('#42')
    expect(getByText(el, 'Add the dot')).not.toBeNull()
    expect(textOf(queryByText(el, /^by /))).toBe('by alice')
    expect(badges(el)).toEqual(['Open'])
    expect(textOf(queryByRole(el, 'group', { name: 'Checks' }))).toBe('6/6 checks')
    expect(queryAllByRole(el, 'listitem').map((node) => node.textContent)).toEqual(['bobapproved', 'carolpending'])
  })

  // The verdict has to be written out, or a grey `circle-slash` is all a dismissed review ever says.
  it('writes each verdict out beside the login, not only as a glyph', () => {
    const reviewers: PullRequestReviewer[] = [
      { login: 'bob', state: 'APPROVED' },
      { login: 'carol', state: 'CHANGES_REQUESTED' },
      { login: 'dan', state: 'DISMISSED' },
      { login: 'eve', state: 'PENDING' },
    ]
    const el = worktreeHoverSheet(details({ reviewers }))

    expect(queryAllByText(el, VERDICT).map((node) => node.textContent)).toEqual(['approved', 'requested changes', 'dismissed', 'pending'])
    expect(queryAllByRole(el, 'listitem')[0]?.hasAttribute('title')).toBe(false)
  })

  it('tints each reviewer by their verdict', () => {
    const reviewers: PullRequestReviewer[] = [
      { login: 'bob', state: 'APPROVED' },
      { login: 'carol', state: 'CHANGES_REQUESTED' },
      { login: 'dan', state: 'DISMISSED' },
      { login: 'eve', state: 'PENDING' },
    ]
    const el = worktreeHoverSheet(details({ reviewers }))

    expect(queryAllByRole(el, 'listitem').map((item) => item.querySelector('i')!.className)).toEqual([
      'codicon codicon-check worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--APPROVED',
      'codicon codicon-request-changes worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--CHANGES_REQUESTED',
      'codicon codicon-circle-slash worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--DISMISSED',
      'codicon codicon-clock worktree-sheet__reviewer-icon worktree-sheet__reviewer-icon--PENDING',
    ])
  })

  // Draftness is a flag on an open PR, not a fourth state, so both words show.
  it('marks a draft beside its state, and keeps the settled states', () => {
    expect(badges(worktreeHoverSheet(details({ pullRequest: pullRequest({ isDraft: true }) })))).toEqual(['Open', 'Draft'])
    expect(badges(worktreeHoverSheet(details({ pullRequest: pullRequest({ state: 'MERGED' }) })))).toEqual(['Merged'])
    expect(badges(worktreeHoverSheet(details({ pullRequest: pullRequest({ state: 'CLOSED' }) })))).toEqual(['Closed'])
  })

  it('says so when there is no pull request, and when the branch is not known yet', () => {
    const el = worktreeHoverSheet(details({ branch: null, pullRequest: null }))

    expect(field(el, 'Branch')).toBe('No branch')
    expect(field(el, 'Pull request')).toBe('None')
    expect(queryByText(el, /^#\d+$/)).toBeNull()
  })

  it('leaves out the check line until a poll lands, and the author of a ghost account', () => {
    const el = worktreeHoverSheet(details({ checkCounts: null, pullRequest: pullRequest({ author: null }) }))

    expect(queryByRole(el, 'group', { name: 'Checks' })).toBeNull()
    expect(queryByText(el, /^by /)).toBeNull()
  })
})

describe('showWorktreeHoverSheet', () => {
  afterEach(() => {
    for (const el of cards()) el.remove()
  })

  it('mounts the card and takes it away again', () => {
    const anchor = document.createElement('div')
    document.body.append(anchor)

    const close = showWorktreeHoverSheet(details(), anchor)
    expect(card()).not.toBeNull()

    close()
    expect(card()).toBeNull()
    anchor.remove()
  })

  /** happy-dom reports every `offsetWidth` as 0, so these stub the sizes a layout engine supplies. */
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
      return card()!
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

    // Clamped back over its own row, the card would cover the row under the pointer, and it takes
    // the pointer now.
    it('opens below the row when it does not fit beside it, and above it at the bottom', () => {
      const below = placed(window.innerWidth - 10, 120)
      expect(below.style.left).toBe(`${String(window.innerWidth - 320)}px`)
      expect(below.style.top).toBe('156px')
      below.remove()

      const above = placed(window.innerWidth - 10, window.innerHeight - 40)
      expect(above.style.top).toBe(`${String(window.innerHeight - 40 - 8 - 240)}px`)
    })

    it('caps the card to the roomier side when it fits neither below nor above the row', () => {
      const tall = window.innerHeight
      const el = placed(window.innerWidth - 10, 100, 320, tall)
      expect(el.style.top).toBe('136px')
      expect(el.style.maxHeight).toBe(`${String(tall - 136)}px`)
    })
  })

  // Declared after `placement` on purpose. A stub restored wrongly leaves every later card
  // measuring `undefined` and positioned at `NaNpx`.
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

  const branch = (): string | null => field(document.body, 'Branch')

  afterEach(() => {
    vi.useRealTimers()
    document.body.replaceChildren()
  })

  // The user asked for one second so a sweep down the sidebar shows nothing at all. Both halves
  // are needed: every other test here passes 3000 explicitly, so the constructor's default was free
  // to drift to any value at all, and the constant alone says nothing about what reads it.
  it('waits the shipped one second, by default and not only by the constant', () => {
    expect(HOVER_SHEET_DELAY_MS).toBe(1000)

    vi.useFakeTimers()
    const controller = new WorktreeHoverSheets(() => ({ details: details(), anchor: anchor() }))

    controller.enter('w1')
    vi.advanceTimersByTime(999)
    expect(card()).toBeNull()

    vi.advanceTimersByTime(1)
    expect(card()).not.toBeNull()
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
    expect(cards()).toHaveLength(1)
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

    expect(card()).not.toBeNull()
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
    expect(card()).toBeNull()

    // The positive control: the same gesture without the `hide` does open a card, so the assertion
    // above is not reading a timer that never fired.
    controller.enter('w1')
    vi.advanceTimersByTime(3000)
    expect(card()).not.toBeNull()
    controller.hide()
    expect(card()).toBeNull()
  })

  it('draws nothing for a worktree that has left the list during the wait', () => {
    vi.useFakeTimers()
    let gone = true
    const controller = sheets(() => (gone ? null : details()))

    controller.enter('w1')
    vi.advanceTimersByTime(3000)
    expect(card()).toBeNull()

    // The positive control: the timer did fire — the same wait against a read that answers draws.
    gone = false
    controller.hide()
    controller.enter('w1')
    vi.advanceTimersByTime(3000)
    expect(card()).not.toBeNull()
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
      expect(cards()).toHaveLength(1)
      controller.dispose()
    })

    // A refresh must not release the row: the next `mouseover` names the same worktree, and a CI
    // poll or a terminal BEL would otherwise restart the wait under a pointer sitting still.
    it('keeps the card when the row it refreshed onto is hovered again', () => {
      vi.useFakeTimers()
      const controller = sheets()

      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      controller.refresh()

      // What the next `mouseover` on that row sends.
      controller.enter('w1')

      expect(card()).not.toBeNull()
      controller.dispose()
    })

    it('closes the card when the row it was drawn for has gone', () => {
      vi.useFakeTimers()
      let gone = false
      const controller = sheets(() => (gone ? null : details()))

      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      expect(card()).not.toBeNull()

      gone = true
      controller.refresh()

      expect(card()).toBeNull()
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
      expect(card()).toBeNull()

      // The positive control: the wait really was armed, so the two assertions above are about
      // `refresh` declining rather than about a timer that was never set.
      vi.advanceTimersByTime(1)
      expect(read).toHaveBeenCalledOnce()
      controller.dispose()
    })
  })

  describe('leaving', () => {

    function opened(): WorktreeHoverSheets {
      vi.useFakeTimers()
      const controller = sheets()
      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      expect(card()).not.toBeNull()
      return controller
    }

    it('drops a wait that has not fired at once', () => {
      vi.useFakeTimers()
      const controller = sheets()
      controller.enter('w1')
      controller.leave()
      vi.advanceTimersByTime(3000)
      expect(card()).toBeNull()
      controller.dispose()
    })

    it('keeps an open card for the grace period, then closes it', () => {
      const controller = opened()
      controller.leave()
      vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS - 1)
      expect(card()).not.toBeNull()
      vi.advanceTimersByTime(1)
      expect(card()).toBeNull()
      // The pointer left for the panes, so nothing re-arms behind it.
      vi.advanceTimersByTime(10_000)
      expect(card()).toBeNull()
      controller.dispose()
    })

    it('keeps the card while the pointer is on it, and closes it after the pointer leaves', () => {
      const controller = opened()
      controller.leave()
      card()!.dispatchEvent(new MouseEvent('mouseenter'))
      vi.advanceTimersByTime(10_000)
      expect(card()).not.toBeNull()

      card()!.dispatchEvent(new MouseEvent('mouseleave'))
      vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS)
      expect(card()).toBeNull()
      controller.dispose()
    })

    it('keeps the card when the pointer comes back to its row', () => {
      const controller = opened()
      const drawn = card()
      controller.leave()
      controller.enter('w1')
      vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS)
      expect(card()).toBe(drawn)
      controller.dispose()
    })

    // A selection dragged past the card's edge crosses the sidebar's rows on its way.
    it('holds the card through a press that drags off it, until the button comes up', () => {
      const controller = opened()
      card()!.dispatchEvent(new MouseEvent('mouseenter'))
      card()!.dispatchEvent(new MouseEvent('mousedown'))
      card()!.dispatchEvent(new MouseEvent('mouseleave'))
      controller.enter('w2')
      controller.leave()
      vi.advanceTimersByTime(10_000)
      expect(card()).not.toBeNull()

      document.dispatchEvent(new MouseEvent('mouseup'))
      vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS)
      expect(card()).toBeNull()
      controller.dispose()
    })

    it('keeps the card when the button comes up over it', () => {
      const controller = opened()
      // What the real pointer sends on its way from the row to the card.
      controller.leave()
      card()!.dispatchEvent(new MouseEvent('mouseenter'))
      card()!.dispatchEvent(new MouseEvent('mousedown'))
      document.dispatchEvent(new MouseEvent('mouseup'))
      vi.advanceTimersByTime(10_000)
      expect(card()).not.toBeNull()
      controller.dispose()
    })

    it('keeps the card when a drag off it ends over its own row', () => {
      const controller = opened()
      card()!.dispatchEvent(new MouseEvent('mouseenter'))
      card()!.dispatchEvent(new MouseEvent('mousedown'))
      card()!.dispatchEvent(new MouseEvent('mouseleave'))
      controller.enter('w1')
      document.dispatchEvent(new MouseEvent('mouseup'))
      vi.advanceTimersByTime(10_000)
      expect(card()).not.toBeNull()
      controller.dispose()
    })

    it('hands over to the row a drag off the card ended on', () => {
      const seen: string[] = []
      vi.useFakeTimers()
      const controller = sheets((id) => {
        seen.push(id)
        return details()
      })
      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      card()!.dispatchEvent(new MouseEvent('mousedown'))
      card()!.dispatchEvent(new MouseEvent('mouseleave'))
      controller.enter('w2')
      document.dispatchEvent(new MouseEvent('mouseup'))
      vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS + 3000)
      expect(seen).toEqual(['w1', 'w2'])
      expect(cards()).toHaveLength(1)
      controller.dispose()
    })

    // Moving to the card at an angle crosses the rows below the one it belongs to.
    it('does not replace the card for a row crossed on the way to it', () => {
      const controller = opened()
      controller.leave()
      controller.enter('w2')
      card()!.dispatchEvent(new MouseEvent('mouseenter'))
      vi.advanceTimersByTime(10_000)
      expect(branch()).not.toBeNull()
      expect(cards()).toHaveLength(1)
      controller.dispose()
    })

    it('moves to another row once the grace period has passed without reaching the card', () => {
      const seen: string[] = []
      vi.useFakeTimers()
      const controller = sheets((id) => {
        seen.push(id)
        return details()
      })
      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      controller.enter('w2')
      vi.advanceTimersByTime(HOVER_SHEET_GRACE_MS)
      expect(card()).toBeNull()
      vi.advanceTimersByTime(3000)
      expect(seen).toEqual(['w1', 'w2'])
      controller.dispose()
    })

    it('gives focus back to what had it when a pressed card closes', () => {
      const input = document.createElement('input')
      document.body.append(input)
      input.focus()
      const controller = opened()
      card()!.dispatchEvent(new MouseEvent('mousedown'))
      input.blur()
      expect(document.activeElement).toBe(document.body)

      controller.hide()
      expect(document.activeElement).toBe(input)
      controller.dispose()
    })

    it('leaves focus alone when something else took it after the press', () => {
      const other = document.createElement('input')
      document.body.append(other)
      const first = document.createElement('input')
      document.body.append(first)
      first.focus()
      const controller = opened()
      card()!.dispatchEvent(new MouseEvent('mousedown'))
      other.focus()

      controller.hide()
      expect(document.activeElement).toBe(other)
      controller.dispose()
    })

    // Archived or filtered away under a press: the card goes, and focus still comes back.
    it('gives focus back when the row of a pressed card goes', () => {
      const input = document.createElement('input')
      document.body.append(input)
      input.focus()
      vi.useFakeTimers()
      let gone = false
      const controller = sheets(() => (gone ? null : details()))
      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      card()!.dispatchEvent(new MouseEvent('mousedown'))
      input.blur()

      gone = true
      controller.refresh()
      expect(card()).toBeNull()
      expect(document.activeElement).toBe(input)
      controller.dispose()
    })

    it('does not start a native drag from the card', () => {
      const controller = opened()
      const drag = new Event('dragstart', { cancelable: true })
      card()!.dispatchEvent(drag)
      expect(drag.defaultPrevented).toBe(true)
      controller.dispose()
    })

    it('does not redraw a card under a held press, even off the card', () => {
      const controller = opened()
      const drawn = card()!
      drawn.dispatchEvent(new MouseEvent('mousedown'))
      drawn.dispatchEvent(new MouseEvent('mouseleave'))
      controller.refresh()
      expect(card()).toBe(drawn)
      controller.dispose()
    })

    it('does not redraw a card under the pointer, but still closes it when its row goes', () => {
      vi.useFakeTimers()
      let gone = false
      const controller = sheets(() => (gone ? null : details()))
      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      const drawn = card()!
      drawn.dispatchEvent(new MouseEvent('mouseenter'))

      controller.refresh()
      expect(card()).toBe(drawn)

      gone = true
      controller.refresh()
      expect(card()).toBeNull()

      // That card went without a `mouseleave`, so the next one must not start out as under the
      // pointer — or no rebuild would ever redraw it.
      gone = false
      controller.enter('w1')
      vi.advanceTimersByTime(3000)
      const next = card()
      controller.refresh()
      expect(card()).not.toBe(next)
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

    expect(card()).toBeNull()
  })
})
