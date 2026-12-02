import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { matchesSearch, metaLine, MyPullRequestsView, OWNER_FILTER_DELAY_MS } from '../../../src/renderer/myPullRequests.ts'
import type { PullRequestMapSource } from '../../../src/renderer/pullRequestMaps.ts'
import type { PullRequestMap } from '../../../src/shared/worktreePullRequest.ts'
import type { MyPullRequest, MyPullRequests, MyPullRequestsSection, MyPullRequestsQuery } from '../../../src/shared/myPullRequests.ts'
import { getAllByRole, getByRole, getByText, queryAllByRole, queryAllByText, queryByRole, queryByText } from '../helpers/query.ts'

function pullRequest(overrides: Partial<MyPullRequest> = {}): MyPullRequest {
  return {
    number: 7, title: 'Fix', url: 'https://github.com/o/r/pull/7', repository: 'O/R', author: 'ann', authorAvatar: null, ownerAvatar: null, ownerIsUser: false, isDraft: false,
    state: 'OPEN', updatedAt: '2026-11-04T00:00:00Z', closedAt: null, reviewDecision: null, reviewers: [], teams: ['o/qa'], checks: null,
    ...overrides,
  }
}

const list = (items: MyPullRequest[], total = items.length) => ({ status: 'ok' as const, value: { items, total } })
const all = (items: MyPullRequest[], total = items.length): MyPullRequests => ({
  created: list(items, total), review: list(items, total), team: list(items, total), closed: list(items, total),
})

interface Read {
  readonly query: MyPullRequestsQuery
  readonly sections: readonly MyPullRequestsSection[]
  resolve(answer: MyPullRequests): void
}

let reads: Read[]
let opened: string[]
let creates: unknown[][]

beforeEach(() => {
  reads = []
  opened = []
  creates = []
  vi.useFakeTimers()
  vi.stubGlobal('steward', {
    myPullRequests: {
      read: (query: MyPullRequestsQuery, sections: readonly MyPullRequestsSection[]) =>
        new Promise<MyPullRequests>((resolve) => reads.push({ query, sections, resolve })),
      repoWorkspaces: () => Promise.resolve({ 'o/r': 'ws-1' }),
    },
    remoteLists: { onRefresh: () => () => {} },
    external: { openURL: (url: string) => opened.push(url) },
    worktrees: {
      create: (...args: unknown[]) => {
        creates.push(args)
        return Promise.resolve(null)
      },
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const settle = () => vi.advanceTimersByTimeAsync(0)
const afterFilterDelay = () => vi.advanceTimersByTimeAsync(OWNER_FILTER_DELAY_MS)
const sectionOf = (view: MyPullRequestsView, section: MyPullRequestsSection) => view.el.querySelector<HTMLElement>(`[data-section="${section}"]`)!
const ownerBoxes = (view: MyPullRequestsView) => queryAllByRole(view.el, 'checkbox') as HTMLInputElement[]
const rowTitles = (root: HTMLElement) => queryAllByRole(root, 'heading').filter((el) => el.getAttribute('aria-level') === '3')
const titles = (view: MyPullRequestsView, section: MyPullRequestsSection) => rowTitles(sectionOf(view, section)).map((el) => el.textContent)
const sortPicker = (view: MyPullRequestsView, section: 'created' | 'review') => getByRole(sectionOf(view, section), 'combobox') as HTMLSelectElement
const moreButton = (view: MyPullRequestsView, section: MyPullRequestsSection) =>
  queryByRole(sectionOf(view, section), 'button', { name: / more on GitHub$/ }) as HTMLButtonElement | null
const status = (view: MyPullRequestsView) => getByRole(view.el, 'status')
const rows = (view: MyPullRequestsView) => queryAllByRole(view.el, 'link')
const META = /^O\/R#7 • |^Review requested from /

function pickSort(view: MyPullRequestsView, section: 'created' | 'review', value: 'created' | 'updated'): void {
  const select = sortPicker(view, section)
  select.value = value
  select.dispatchEvent(new Event('change'))
}

describe('MyPullRequestsView', () => {
  it('names the reviewers behind a verdict, and shows nothing without one', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve({
      created: list([pullRequest({ reviewDecision: 'APPROVED', reviewers: ['ann', 'bob'] })]),
      review: list([pullRequest({ reviewDecision: 'CHANGES_REQUESTED', reviewers: ['cy'] })]),
      team: list([pullRequest()]),
      closed: list([]),
    })
    await settle()
    const review = (section: MyPullRequestsSection) => queryByText(sectionOf(view, section), /^(Approved|Changes requested) by /)?.textContent ?? ''
    expect(review('created')).toBe('Approved by ann, bob')
    expect(review('review')).toBe('Changes requested by cy')
    expect(review('team')).toBe('')
    expect(getByText(sectionOf(view, 'created'), 'Approved by ann, bob').getAttribute('title')).toBe('Approved by ann, bob')
  })

  it('reloads only the section whose order changed, and keeps the other sections', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'first' })]))
    await settle()

    pickSort(view, 'review', 'created')
    expect(reads[1]!.sections).toEqual(['review'])
    expect(reads[1]!.query).toEqual({ created: 'updated', review: 'created', excludedOwners: [] })
    reads[1]!.resolve({ review: list([pullRequest({ title: 'newest' })]) })
    await settle()

    expect(titles(view, 'review')).toEqual(['newest'])
    expect(titles(view, 'created')).toEqual(['first'])
  })

  // A full reload started before a sort change answers last: its stale answer for that section is dropped.
  it('drops a stale answer for a section that a later read already answered', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'first' })]))
    await settle()

    view.show()
    pickSort(view, 'created', 'created')
    reads[2]!.resolve({ created: list([pullRequest({ title: 'by creation' })]) })
    await settle()
    reads[1]!.resolve(all([pullRequest({ title: 'stale' })]))
    await settle()

    expect(titles(view, 'created')).toEqual(['by creation'])
    // The positive control: the same stale read still lands where nothing newer was asked for.
    expect(titles(view, 'team')).toEqual(['stale'])
  })

  it('shows the order picked last when the user changes it back and forth during slow reads', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'first' })]))
    await settle()

    pickSort(view, 'created', 'created')
    pickSort(view, 'created', 'updated')
    pickSort(view, 'created', 'created')
    reads[1]!.resolve({ created: list([pullRequest({ title: 'created 1' })]) })
    reads[2]!.resolve({ created: list([pullRequest({ title: 'updated' })]) })
    reads[3]!.resolve({ created: list([pullRequest({ title: 'created 2' })]) })
    await settle()

    expect(titles(view, 'created')).toEqual(['created 2'])
    expect(sortPicker(view, 'created').value).toBe('created')
  })

  it('keeps a picked order on its picker while another section answers first', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'first' })]))
    await settle()

    pickSort(view, 'created', 'created')
    pickSort(view, 'review', 'created')
    reads[2]!.resolve({ review: list([pullRequest({ title: 'review by creation' })]) })
    await settle()

    expect(sortPicker(view, 'created').value).toBe('created')
  })

  it('links More on GitHub to the order on screen while a new order loads', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest()], 30))
    await settle()

    pickSort(view, 'created', 'created')
    moreButton(view, 'created')!.click()
    expect(decodeURIComponent(opened[0]!)).toContain('author:@me sort:updated-desc')
  })

  it('lists every owner it has seen, and reloads all sections without the ones unchecked', async () => {
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    reads[0]!.resolve(all([pullRequest({ repository: 'zed/r' }), pullRequest({ repository: 'Acme/r' }), pullRequest({ repository: 'ann/r' })]))
    await settle()
    expect(ownerBoxes(view).map((box) => [box.value, box.checked])).toEqual([['Acme', true], ['ann', true], ['zed', true]])

    const acme = ownerBoxes(view)[0]!
    acme.focus()
    acme.click()
    await afterFilterDelay()
    expect(reads[1]!.sections).toEqual(['created', 'review', 'team', 'closed'])
    expect(reads[1]!.query.excludedOwners).toEqual(['Acme'])
    reads[1]!.resolve(all([pullRequest({ repository: 'ann/r' })]))
    await settle()

    expect(ownerBoxes(view).map((box) => [box.value, box.checked])).toEqual([['Acme', false], ['ann', true], ['zed', true]])
    expect(document.activeElement).toBe(acme)
    ownerBoxes(view)[0]!.click()
    await afterFilterDelay()
    expect(reads[2]!.query.excludedOwners).toEqual([])
  })

  it('keeps focus on the clicked checkbox when the answer brings a new owner', async () => {
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    reads[0]!.resolve(all([pullRequest({ repository: 'acme/r' }), pullRequest({ repository: 'ann/r' })]))
    await settle()
    ownerBoxes(view)[0]!.focus()
    ownerBoxes(view)[0]!.click()
    await afterFilterDelay()
    reads[1]!.resolve(all([pullRequest({ repository: 'ann/r' }), pullRequest({ repository: 'bob/r' })]))
    await settle()

    expect(ownerBoxes(view).map((box) => box.value)).toEqual(['acme', 'ann', 'bob'])
    expect(document.activeElement).toBe(ownerBoxes(view)[0])
  })

  it('reads once for a run of checkbox clicks', async () => {
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    reads[0]!.resolve(all([pullRequest({ repository: 'acme/r' }), pullRequest({ repository: 'ann/r' })]))
    await settle()
    ownerBoxes(view)[0]!.click()
    ownerBoxes(view)[1]!.click()
    await settle()
    expect(reads).toHaveLength(1)
    await afterFilterDelay()
    expect(reads.map((read) => read.query.excludedOwners)).toEqual([[], ['acme', 'ann']])
  })

  it('reads every section for a sort change that overlaps a filter change', async () => {
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    reads[0]!.resolve(all([pullRequest({ repository: 'acme/r' })]))
    await settle()
    ownerBoxes(view)[0]!.click()
    pickSort(view, 'review', 'created')
    expect(reads[1]!.sections).toEqual(['created', 'review', 'team', 'closed'])
    expect(reads[1]!.query).toEqual({ created: 'updated', review: 'created', excludedOwners: ['acme'] })
    await afterFilterDelay()
    expect(reads).toHaveLength(2)

    pickSort(view, 'review', 'updated')
    expect(reads[2]!.sections).toEqual(['created', 'review', 'team', 'closed'])
    reads[1]!.resolve(all([]))
    reads[2]!.resolve(all([]))
    await settle()
    // The positive control: with no filter read in flight, a sort change reads its section only.
    pickSort(view, 'created', 'created')
    expect(reads[3]!.sections).toEqual(['created'])
  })

  it('puts a checkbox back when the read it started fails', async () => {
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    reads[0]!.resolve(all([pullRequest({ repository: 'acme/r' })]))
    await settle()
    window.steward.myPullRequests.read = () => Promise.reject(new Error('gone'))
    const box = ownerBoxes(view)[0]!
    box.click()
    await afterFilterDelay()
    expect(box.checked).toBe(true)
  })

  it('keeps a checkbox click that is still waiting when an earlier read fails', async () => {
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    reads[0]!.resolve(all([pullRequest({ repository: 'acme/r' })]))
    await settle()
    const read = window.steward.myPullRequests.read
    window.steward.myPullRequests.read = () => Promise.reject(new Error('gone'))
    pickSort(view, 'review', 'created')
    window.steward.myPullRequests.read = read
    const box = ownerBoxes(view)[0]!
    box.click()
    await settle()
    expect(box.checked).toBe(false)
    await afterFilterDelay()
    expect(reads.at(-1)!.query.excludedOwners).toEqual(['acme'])
  })

  it('hides the owner list until an answer names an owner', () => {
    const view = new MyPullRequestsView()
    view.show()
    expect(getByRole(view.el, 'group', { name: 'Repository owners' }).hidden).toBe(true)
  })

  it('keeps Loading… up when a stale answer lands first', async () => {
    const view = new MyPullRequestsView()
    view.show()
    view.show()
    reads[0]!.resolve(all([pullRequest()]))
    await settle()
    expect(status(view).hidden).toBe(false)
    expect(status(view).textContent).toBe('Loading…')
  })

  it('shows the lists before the workspace map answers', async () => {
    let answerMap = (_map: Record<string, string>): void => {}
    window.steward.myPullRequests.repoWorkspaces = () => new Promise((resolve) => (answerMap = resolve))
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'first' })]))
    await settle()
    expect(titles(view, 'created')).toEqual(['first'])
    answerMap({})
  })

  it('says so when the first read fails, and shows Loading… again on the next try', async () => {
    const read = window.steward.myPullRequests.read
    window.steward.myPullRequests.read = () => Promise.reject(new Error('gone'))
    const view = new MyPullRequestsView()
    view.show()
    await settle()
    expect([status(view).hidden, status(view).textContent]).toEqual([false, "Couldn't read your pull requests."])

    window.steward.myPullRequests.read = read
    view.show()
    expect(status(view).textContent).toBe('Loading…')
  })

  it('ignores a failure of a read that a newer read replaced', async () => {
    let fail = (): void => {}
    window.steward.myPullRequests.read = () => new Promise((_resolve, reject) => (fail = () => reject(new Error('gone'))))
    const view = new MyPullRequestsView()
    view.show()
    const failFirst = fail
    view.show()
    failFirst()
    await settle()
    expect(status(view).textContent).toBe('Loading…')
  })

  it('enables the worktree items when the workspace map lands after the lists, and keeps only the newest map', async () => {
    const maps: Array<(map: Record<string, string>) => void> = []
    window.steward.myPullRequests.repoWorkspaces = () => new Promise((resolve) => maps.push(resolve))
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    view.show()
    reads[1]!.resolve({ created: list([pullRequest({ title: 'mapped' })]), review: list([]), team: list([]), closed: list([]) })
    await settle()
    maps[1]!({ 'o/r': 'ws-1' })
    await settle()
    maps[0]!({})
    await settle()

    rows(view)[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const open = getByRole(document.body, 'menuitem', { name: 'Open in New Worktree' })
    expect(open.getAttribute('aria-disabled') === 'true').toBe(false)
  })

  it('puts the picker back on the shown order when a sort change fails', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'first' })]))
    await settle()

    window.steward.myPullRequests.read = () => Promise.reject(new Error('gone'))
    pickSort(view, 'review', 'created')
    await settle()

    expect(sortPicker(view, 'review').value).toBe('updated')
    expect(titles(view, 'review')).toEqual(['first'])
  })

  it('offers More on GitHub only past the section limit', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve({ ...all([pullRequest()], 20), closed: list([pullRequest()], 11) })
    await settle()

    expect(moreButton(view, 'created')).toBeNull()
    const more = moreButton(view, 'closed')!
    expect(more.textContent).toBe('10 more on GitHub')
    more.click()
    expect(opened[0]).toMatch(/^https:\/\/github\.com\/pulls\?q=is%3Apr%20is%3Aclosed/)
  })

  it('shows Open worktree for a pull request a worktree has, and opens that worktree on click', async () => {
    const listeners: Array<(map: PullRequestMap) => void> = []
    const worktrees = {
      value: {} as PullRequestMap,
      subscribe: (listener: (map: PullRequestMap) => void) => {
        listeners.push(listener)
        return () => undefined
      },
    } satisfies PullRequestMapSource
    const openedWorktrees: string[] = []
    const view = new MyPullRequestsView(undefined, worktrees, (id) => openedWorktrees.push(id))
    view.show()
    reads[0]!.resolve({
      created: list([pullRequest({ title: 'checked out' }), pullRequest({ title: 'other', number: 8, url: 'https://github.com/o/r/pull/8' })]),
      review: list([]), team: list([]), closed: list([]),
    })
    await settle()
    const chips = () => queryAllByRole(view.el, 'button', { name: 'Open worktree' })
    expect(chips()).toHaveLength(0)

    const detected = { url: 'https://github.com/o/r/pull/7' } as PullRequestMap[string]
    worktrees.value = { 'wt-1': detected }
    listeners.forEach((listener) => listener(worktrees.value))
    const rowWith = (chip: HTMLElement) => rowTitles(chip.closest<HTMLElement>('[role="link"]')!)[0]!.textContent
    expect(chips().map(rowWith)).toEqual(['checked out'])

    chips()[0]!.click()
    expect(openedWorktrees).toEqual(['wt-1'])
    expect(opened).toEqual([])
  })

  it('keeps the rows, and so keyboard focus, when a map push changes no worktree URL', async () => {
    const listeners: Array<(map: PullRequestMap) => void> = []
    const worktrees = {
      value: { 'wt-1': { url: 'https://github.com/o/r/pull/7', title: 'old' } as PullRequestMap[string] } as PullRequestMap,
      subscribe: (listener: (map: PullRequestMap) => void) => {
        listeners.push(listener)
        return () => undefined
      },
    } satisfies PullRequestMapSource
    const view = new MyPullRequestsView(undefined, worktrees)
    view.show()
    reads[0]!.resolve(all([pullRequest()]))
    await settle()
    const row = rows(view)[0]

    worktrees.value = { 'wt-1': { url: 'https://github.com/o/r/pull/7', title: 'new' } as PullRequestMap[string] }
    listeners.forEach((listener) => listener(worktrees.value))
    expect(rows(view)[0]).toBe(row)

    // The positive control: a new URL does redraw.
    worktrees.value = { 'wt-2': { url: 'https://github.com/o/r/pull/9' } as PullRequestMap[string] }
    listeners.forEach((listener) => listener(worktrees.value))
    expect(rows(view)[0]).not.toBe(row)
  })

  it('offers the worktree items only for an open pull request in a repository a workspace holds', async () => {
    const view = new MyPullRequestsView()
    document.body.append(view.el)
    view.show()
    reads[0]!.resolve({
      created: list([pullRequest({ title: 'mapped' }), pullRequest({ title: 'elsewhere', repository: 'x/y' })]),
      review: list([]), team: list([]),
      closed: list([pullRequest({ title: 'merged', state: 'MERGED', closedAt: '2026-11-04T00:00:00Z' })]),
    })
    await settle()

    const disabled = (title: string): boolean[] => {
      const row = getAllByRole(view.el, 'link').find((el) => el.textContent?.includes(title))!
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      const items = queryAllByRole(document.body, 'menuitem', { name: /Worktree/ })
      const answer = items.map((el) => el.getAttribute('aria-disabled') === 'true')
      queryByRole(document.body, 'menu')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      queryAllByRole(document.body, 'menu').forEach((el) => el.remove())
      return answer
    }
    expect(disabled('mapped')).toEqual([false, false, false])
    expect(disabled('elsewhere')).toEqual([true, true, true])
    expect(disabled('merged')).toEqual([true, true, true])

    ;(window.steward.worktrees as { create: unknown }).create = () => new Promise(() => {})
    ;(getByRole(view.el, 'button', { name: 'Review in worktree' }) as HTMLButtonElement).click()
    expect(disabled('mapped')).toEqual([true, true, true])
  })
})

describe('avatars', () => {
  const avatarOf = (view: MyPullRequestsView) => getByRole(sectionOf(view, 'created'), 'link').firstElementChild!.firstElementChild as HTMLElement

  it('leads the row with the author picture, and puts their initials in its place when it fails', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ ownerAvatar: 'https://a/owner', authorAvatar: 'https://a/ann' })]))
    await settle()
    const picture = avatarOf(view)
    expect([picture.getAttribute('src'), picture.getAttribute('referrerpolicy'), picture.getAttribute('alt')]).toEqual(['https://a/ann', 'no-referrer', ''])
    // The owner's logo is in the filter chips, not in the row.
    expect(sectionOf(view, 'created').querySelector('img[src="https://a/owner"]')).toBeNull()

    picture.dispatchEvent(new Event('error'))
    expect(avatarOf(view).textContent).toBe('AN')
  })

  it('draws initials for an author with no picture', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ author: 'bob' })]))
    await settle()
    expect(avatarOf(view).textContent).toBe('BO')
  })

  it('draws each owner logo in the filter, keeps it after the owner leaves the list, and drops one that fails', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([
      pullRequest({ repository: 'acme/r', ownerAvatar: null }),
      pullRequest({ repository: 'acme/s', ownerAvatar: 'https://a/acme' }),
      pullRequest({ repository: 'ann/r', ownerAvatar: 'https://a/ann', ownerIsUser: true }),
      pullRequest({ repository: 'zed/r', ownerAvatar: null }),
    ]))
    await settle()
    const owners = () => ownerBoxes(view).map((box) => box.closest('label')!)
    const logos = () => owners().map((owner) => owner.querySelector('img')?.getAttribute('src') ?? null)
    expect(owners().map((owner) => owner.textContent)).toEqual(['acme', 'ann', 'zed'])
    expect(logos()).toEqual(['https://a/acme', 'https://a/ann', null])
    expect(owners().map((owner) => owner.querySelector('img')?.classList.contains('my-pulls__owner-logo--round'))).toEqual([false, true, undefined])

    view.show()
    reads[1]!.resolve(all([pullRequest({ repository: 'zed/r', ownerAvatar: 'https://a/zed' })]))
    await settle()
    expect(logos()).toEqual(['https://a/acme', 'https://a/ann', 'https://a/zed'])

    view.show()
    reads[2]!.resolve(all([pullRequest({ repository: 'acme/r', ownerAvatar: null })]))
    await settle()
    expect(logos()).toEqual(['https://a/acme', 'https://a/ann', 'https://a/zed'])

    owners()[0]!.querySelector('img')!.dispatchEvent(new Event('error'))
    expect(logos()).toEqual([null, 'https://a/ann', 'https://a/zed'])
  })

  it('draws no empty part for a deleted author', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ author: null })]))
    await settle()
    const meta = sectionOf(view, 'created').querySelector<HTMLElement>('.my-pulls-row__meta')!
    expect(meta.textContent).toBe('O/R#7')
    expect(meta.title.split('\n')[0]).toMatch(/^O\/R#7 • Updated /)
  })
})

describe('the reason line', () => {
  it('puts why a pull request is on the list on a line of its own, and only in the sections that need one', async () => {
    vi.setSystemTime(Date.parse('2026-11-05T00:00:00Z'))
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ teams: ['o/qa', 'o/design'] })]))
    await settle()
    const lines = (section: MyPullRequestsSection) =>
      queryAllByText(sectionOf(view, section), META).map((el) => el.textContent)
    expect(lines('team')).toEqual(['O/R#7 • ann', 'Review requested from o/qa, o/design'])
    expect(lines('review')).toEqual(['O/R#7 • ann', 'Review requested from you'])
    expect(lines('created')).toEqual(['O/R#7 • ann'])
  })
})

describe('metaLine', () => {
  it('says why a pull request is on the list', () => {
    const now = Date.parse('2026-11-05T00:00:00Z')
    const pr = pullRequest({ repository: 'o/r' })
    expect(metaLine(pr, 'team', now)).toBe('o/r#7 • ann • Updated yesterday • Review requested from o/qa')
    expect(metaLine(pr, 'review', now)).toBe('o/r#7 • ann • Updated yesterday • Review requested from you')
    expect(metaLine({ ...pr, state: 'MERGED', closedAt: '2026-11-04T00:00:00Z' }, 'closed', now)).toBe('o/r#7 • ann • Merged yesterday')
  })
})

describe('the tabs', () => {
  const tabs = (view: MyPullRequestsView) => queryAllByRole(view.el, 'tab')

  it('shows one list at a time, Needs my review first, with each count', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve({ review: list([pullRequest()], 3), created: list([pullRequest()], 2), team: list([]), closed: list([pullRequest()], 11) })
    await settle()

    expect(tabs(view).map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
      ['Needs my review3', 'true'],
      ['Created by me2', 'false'],
      ['My teams0', 'false'],
      ['Recently closed11', 'false'],
    ])
    expect(tabs(view).map((tab) => tab.querySelector('[data-attention]') !== null)).toEqual([true, false, false, false])
    const visible = () => (['review', 'created', 'team', 'closed'] as const).filter((section) => !sectionOf(view, section).hidden)
    expect(visible()).toEqual(['review'])

    tabs(view)[1]!.click()
    expect(visible()).toEqual(['created'])
    expect(tabs(view)[1]!.getAttribute('aria-selected')).toBe('true')
  })
})

describe('the search field', () => {
  const search = (view: MyPullRequestsView, text: string): void => {
    const input = getByRole(view.el, 'searchbox', { name: 'Search pull requests' }) as HTMLInputElement
    input.value = text
    input.dispatchEvent(new Event('input'))
  }

  it('matches the title, the repository and number, and the author, ignoring case', () => {
    const pr = pullRequest({ title: 'Fix the Dot', repository: 'acme/web', number: 12, author: 'Ann' })
    expect(['dot', 'ACME/WEB#12', 'ann', '', '  '].map((text) => matchesSearch(pr, text))).toEqual([true, true, true, true, true])
    expect(matchesSearch(pr, 'bob')).toBe(false)
  })

  it('narrows the rows without reading again, and says when nothing matches', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'alpha' }), pullRequest({ title: 'beta', number: 8 })], 30))
    await settle()

    search(view, 'bet')
    expect(titles(view, 'review')).toEqual(['beta'])
    // What is left on GitHub does not change with what the search hides.
    expect(moreButton(view, 'review')!.textContent).toBe('28 more on GitHub')
    search(view, 'gamma')
    expect(getByText(sectionOf(view, 'review'), 'No pull request matches the search.')).not.toBeNull()
    expect(reads).toHaveLength(1)
  })
})

describe('the header and row buttons', () => {
  it('reads every list again on Refresh', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([]))
    await settle()
    ;(getByRole(view.el, 'button', { name: 'Refresh' }) as HTMLButtonElement).click()
    expect(reads[1]!.sections).toEqual(['created', 'review', 'team', 'closed'])
  })

  it('offers Review in worktree for an open pull request a workspace holds, and starts the review without opening the browser', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve({
      review: list([pullRequest({ title: 'mapped' }), pullRequest({ title: 'elsewhere', number: 8, repository: 'x/y' })]),
      created: list([]), team: list([]), closed: list([]),
    })
    await settle()
    const buttons = queryAllByRole(sectionOf(view, 'review'), 'button', { name: 'Review in worktree' })
    expect(buttons.map((button) => rowTitles(button.closest<HTMLElement>('[role="link"]')!)[0]!.textContent)).toEqual(['mapped'])

    buttons[0]!.click()
    expect(creates).toEqual([['ws-1', { kind: 'pullRequest', pullRequest: { number: 7, worktreeName: expect.any(String) } }, '', true, true]])
    expect(opened).toEqual([])
  })

  it('shows Creating… and blocks a second click until the worktree is made', async () => {
    let finish!: (refusal: string | null) => void
    ;(window.steward.worktrees as { create: unknown }).create = (...args: unknown[]) => {
      creates.push(args)
      return new Promise<string | null>((resolve) => (finish = resolve))
    }
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve({ review: list([pullRequest()]), created: list([]), team: list([]), closed: list([]) })
    await settle()
    ;(getByRole(sectionOf(view, 'review'), 'button', { name: 'Review in worktree' }) as HTMLButtonElement).click()

    const busy = getByRole(sectionOf(view, 'review'), 'button', { name: 'Creating…' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    busy.click()
    expect(creates).toHaveLength(1)

    finish(null)
    await settle()
    expect(queryByRole(sectionOf(view, 'review'), 'button', { name: 'Creating…' })).toBeNull()
    expect(queryByRole(sectionOf(view, 'review'), 'button', { name: 'Review in worktree' })).not.toBeNull()
  })

  it('passes a refusal on, ends the busy state, and keeps focus on the row', async () => {
    let finish!: (refusal: string | null) => void
    ;(window.steward.worktrees as { create: unknown }).create = () => new Promise<string | null>((resolve) => (finish = resolve))
    const refusals: string[] = []
    const view = new MyPullRequestsView((message) => refusals.push(message))
    document.body.append(view.el)
    view.el.hidden = false
    view.show()
    reads[0]!.resolve({ review: list([pullRequest()]), created: list([]), team: list([]), closed: list([]) })
    await settle()
    const button = getByRole(sectionOf(view, 'review'), 'button', { name: 'Review in worktree' }) as HTMLButtonElement
    button.focus()
    button.click()
    expect(document.activeElement).toBe(rows(view).find((row) => sectionOf(view, 'review').contains(row)))

    finish('No branch.')
    await settle()
    expect(refusals).toEqual(['No branch.'])
    expect(queryByRole(sectionOf(view, 'review'), 'button', { name: 'Review in worktree' })).not.toBeNull()
    expect(document.activeElement).toBe(rows(view).find((row) => sectionOf(view, 'review').contains(row)))
  })
})
