import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { metaLine, MyPullRequestsView, OWNER_FILTER_DELAY_MS } from '../../../src/renderer/myPullRequests.ts'
import type { PullRequestMapSource } from '../../../src/renderer/pullRequestMaps.ts'
import type { PullRequestMap } from '../../../src/shared/worktreePullRequest.ts'
import type { MyPullRequest, MyPullRequests, MyPullRequestsSection, MyPullRequestsQuery } from '../../../src/shared/myPullRequests.ts'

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
const ownerBoxes = (view: MyPullRequestsView) => [...view.el.querySelectorAll<HTMLInputElement>('.my-pulls__owner input')]
const titles = (view: MyPullRequestsView, section: MyPullRequestsSection) =>
  [...view.el.querySelectorAll(`[data-section="${section}"] .my-pulls-row__title`)].map((el) => el.textContent)

function pickSort(view: MyPullRequestsView, section: 'created' | 'review', value: 'created' | 'updated'): void {
  const select = view.el.querySelector<HTMLSelectElement>(`[data-section="${section}"] select`)!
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
    const review = (section: MyPullRequestsSection) => view.el.querySelector(`[data-section="${section}"] .my-pulls-row__review`)!.textContent
    expect(review('created')).toBe('Approved by ann, bob')
    expect(review('review')).toBe('Changes requested by cy')
    expect(review('team')).toBe('')
    expect(view.el.querySelector('[data-section="created"] .my-pulls-row__decision')!.getAttribute('title')).toBe('Approved by ann, bob')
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
    expect(view.el.querySelector<HTMLSelectElement>('[data-section="created"] select')!.value).toBe('created')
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

    expect(view.el.querySelector<HTMLSelectElement>('[data-section="created"] select')!.value).toBe('created')
  })

  it('links More on GitHub to the order on screen while a new order loads', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest()], 30))
    await settle()

    pickSort(view, 'created', 'created')
    view.el.querySelector<HTMLButtonElement>('[data-section="created"] .my-pulls-section__more')!.click()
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
    const box = view.el.querySelector<HTMLInputElement>('.my-pulls__owner input')!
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
    expect(view.el.querySelector<HTMLElement>('.my-pulls__owners')!.hidden).toBe(true)
  })

  it('keeps Loading… up when a stale answer lands first', async () => {
    const view = new MyPullRequestsView()
    const status = view.el.querySelector<HTMLElement>('.my-pulls__status')!
    view.show()
    view.show()
    reads[0]!.resolve(all([pullRequest()]))
    await settle()
    expect(status.hidden).toBe(false)
    expect(status.textContent).toBe('Loading…')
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
    const status = view.el.querySelector<HTMLElement>('.my-pulls__status')!
    view.show()
    await settle()
    expect([status.hidden, status.textContent]).toEqual([false, "Couldn't read your pull requests."])

    window.steward.myPullRequests.read = read
    view.show()
    expect(status.textContent).toBe('Loading…')
  })

  it('ignores a failure of a read that a newer read replaced', async () => {
    let fail = (): void => {}
    window.steward.myPullRequests.read = () => new Promise((_resolve, reject) => (fail = () => reject(new Error('gone'))))
    const view = new MyPullRequestsView()
    const status = view.el.querySelector<HTMLElement>('.my-pulls__status')!
    view.show()
    const failFirst = fail
    view.show()
    failFirst()
    await settle()
    expect(status.textContent).toBe('Loading…')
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

    view.el.querySelector<HTMLElement>('.my-pulls-row')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
    const open = [...document.body.querySelectorAll('.file-tree-menu__item')].find((el) => el.textContent === 'Open in New Worktree')!
    expect(open.classList.contains('file-tree-menu__item--disabled')).toBe(false)
  })

  it('puts the picker back on the shown order when a sort change fails', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ title: 'first' })]))
    await settle()

    window.steward.myPullRequests.read = () => Promise.reject(new Error('gone'))
    pickSort(view, 'review', 'created')
    await settle()

    expect(view.el.querySelector<HTMLSelectElement>('[data-section="review"] select')!.value).toBe('updated')
    expect(titles(view, 'review')).toEqual(['first'])
  })

  it('offers More on GitHub only past the section limit', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve({ ...all([pullRequest()], 20), closed: list([pullRequest()], 11) })
    await settle()

    expect(view.el.querySelector('[data-section="created"] .my-pulls-section__more')).toBeNull()
    const more = view.el.querySelector<HTMLButtonElement>('[data-section="closed"] .my-pulls-section__more')!
    expect(more.textContent).toBe('10 more on GitHub')
    more.click()
    expect(opened[0]).toMatch(/^https:\/\/github\.com\/pulls\?q=is%3Apr%20is%3Aclosed/)
  })

  it('shows a Worktree chip for a pull request a worktree has, and opens that worktree on click', async () => {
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
    const chips = () => [...view.el.querySelectorAll<HTMLButtonElement>('.my-pulls-row__worktree-chip')]
    expect(chips()).toHaveLength(0)

    const detected = { url: 'https://github.com/o/r/pull/7' } as PullRequestMap[string]
    worktrees.value = { 'wt-1': detected }
    listeners.forEach((listener) => listener(worktrees.value))
    const rowWith = (chip: HTMLElement) => chip.closest('.my-pulls-row')!.querySelector('.my-pulls-row__title')!.textContent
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
    const row = view.el.querySelector('.my-pulls-row')

    worktrees.value = { 'wt-1': { url: 'https://github.com/o/r/pull/7', title: 'new' } as PullRequestMap[string] }
    listeners.forEach((listener) => listener(worktrees.value))
    expect(view.el.querySelector('.my-pulls-row')).toBe(row)

    // The positive control: a new URL does redraw.
    worktrees.value = { 'wt-2': { url: 'https://github.com/o/r/pull/9' } as PullRequestMap[string] }
    listeners.forEach((listener) => listener(worktrees.value))
    expect(view.el.querySelector('.my-pulls-row')).not.toBe(row)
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
      const row = [...view.el.querySelectorAll<HTMLElement>('.my-pulls-row')].find((el) => el.textContent?.includes(title))!
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))
      const items = [...document.body.querySelectorAll('.file-tree-menu__item')].filter((el) => el.textContent?.includes('Worktree'))
      const answer = items.map((el) => el.classList.contains('file-tree-menu__item--disabled'))
      document.body.querySelector<HTMLElement>('.file-tree-menu')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      document.body.querySelectorAll('.file-tree-menu, .file-tree-menu-scrim').forEach((el) => el.remove())
      return answer
    }
    expect(disabled('mapped')).toEqual([false, false, false])
    expect(disabled('elsewhere')).toEqual([true, true, true])
    expect(disabled('merged')).toEqual([true, true, true])
  })
})

describe('avatars', () => {
  it('draws the owner logo before the repository and the author picture before the author, and drops one that fails', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ ownerAvatar: 'https://a/owner', authorAvatar: 'https://a/ann' })]))
    await settle()
    const meta = view.el.querySelector<HTMLElement>('[data-section="created"] .my-pulls-row__meta')!
    const images = [...meta.querySelectorAll('img')]
    expect(images.map((img) => [img.getAttribute('src'), img.nextSibling?.textContent])).toEqual([
      ['https://a/owner', 'O/R#7'],
      ['https://a/ann', 'ann'],
    ])
    expect(images.every((img) => img.getAttribute('referrerpolicy') === 'no-referrer' && img.getAttribute('alt') === '')).toBe(true)
    expect(meta.title).toBe(`${meta.textContent}\nhttps://github.com/o/r/pull/7`)

    images[1]!.dispatchEvent(new Event('error'))
    expect(meta.querySelectorAll('img')).toHaveLength(1)
  })

  it('draws a user owner round and an organisation owner square', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve({
      created: list([pullRequest({ ownerAvatar: 'https://a/org' })]),
      review: list([pullRequest({ ownerAvatar: 'https://a/user', ownerIsUser: true })]),
      team: list([]), closed: list([]),
    })
    await settle()
    const round = (section: MyPullRequestsSection) =>
      view.el.querySelector(`[data-section="${section}"] .my-pulls-row__avatar`)!.classList.contains('my-pulls-row__avatar--round')
    expect([round('created'), round('review')]).toEqual([false, true])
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
    const owners = () => [...view.el.querySelectorAll<HTMLElement>('.my-pulls__owner')]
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

  it('draws no author picture and no empty part for a deleted author', async () => {
    const view = new MyPullRequestsView()
    view.show()
    reads[0]!.resolve(all([pullRequest({ author: null, authorAvatar: 'https://a/ghost', ownerAvatar: 'https://a/owner' })]))
    await settle()
    const meta = view.el.querySelector<HTMLElement>('[data-section="created"] .my-pulls-row__meta')!
    expect([...meta.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(['https://a/owner'])
    expect(meta.textContent).toMatch(/^O\/R#7 • Updated /)
    expect(meta.title.split('\n')[0]).toBe(meta.textContent)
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
      [...view.el.querySelectorAll(`[data-section="${section}"] .my-pulls-row__meta`)].map((el) => el.textContent)
    expect(lines('team')).toEqual(['O/R#7 • ann • Updated yesterday', 'Review requested from o/qa, o/design'])
    expect(lines('review')).toEqual(['O/R#7 • ann • Updated yesterday', 'Review requested from you'])
    expect(lines('created')).toEqual(['O/R#7 • ann • Updated yesterday'])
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
