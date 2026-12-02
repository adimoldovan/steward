import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BROWSE_URL_FRESHNESS_MS,
  cappedCountLabel,
  REMOTE_LIST_FRESHNESS_MS,
  RemoteListCache,
  RemoteListPaneView,
  type RemoteListPresentation,
  type RemoteListSource,
} from '../../../src/renderer/remoteListPane.ts'
import type { RemoteListRead } from '../../../src/shared/remoteList.ts'
import { getByRole, getByText, queryAllByRole, queryByRole, queryByText } from '../helpers/query.ts'

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

interface Held<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function held<T>(): Held<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

let refreshHandlers: Set<() => void>
let opened: string[]

beforeEach(() => {
  refreshHandlers = new Set()
  opened = []
  vi.stubGlobal('steward', {
    remoteLists: {
      onRefresh: (cb: () => void) => {
        refreshHandlers.add(cb)
        return () => refreshHandlers.delete(cb)
      },
    },
    external: { openURL: (url: string) => opened.push(url) },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

function presentation(overrides: Partial<RemoteListPresentation> = {}): RemoteListPresentation {
  return {
    icon: 'issues',
    title: 'Things',
    identity: 'id-1',
    refreshNoun: 'things',
    browseHelp: 'Open things',
    unavailableTitle: 'Things Unavailable',
    unavailableIcon: 'report',
    emptyState: { icon: 'pass', title: 'No Things', message: 'Nothing here.' },
    unconfiguredState: null,
    countLabel: (count) => `n=${count}`,
    ...overrides,
  }
}

interface Harness {
  view: RemoteListPaneView<string>
  cache: RemoteListCache
  clock: { now: number }
  fetches: Array<Held<RemoteListRead<string>>>
  browses: Array<Held<string | null>>
  source: (overrides?: Partial<Omit<RemoteListSource<string>, 'presentation'>> & { presentation?: Partial<RemoteListPresentation> }) => RemoteListSource<string>
}

function harness(): Harness {
  const clock = { now: 1_000 }
  const cache = new RemoteListCache(() => clock.now)
  const view = new RemoteListPaneView<string>(cache)
  document.body.append(view.el)
  const fetches: Array<Held<RemoteListRead<string>>> = []
  const browses: Array<Held<string | null>> = []
  const source: Harness['source'] = (overrides = {}) => {
    const { presentation: p, ...rest } = overrides
    return {
      presentation: presentation(p),
      fetch: () => {
        const next = held<RemoteListRead<string>>()
        fetches.push(next)
        return next.promise
      },
      browseURL: () => {
        const next = held<string | null>()
        browses.push(next)
        return next.promise
      },
      row: (item) => {
        const el = document.createElement('div')
        el.setAttribute('role', 'listitem')
        el.textContent = item
        return el
      },
      ...rest,
    }
  }
  return { view, cache, clock, fetches, browses, source }
}

const q = (view: RemoteListPaneView<string>, selector: string): HTMLElement | null => view.el.querySelector(selector)
const rows = (view: RemoteListPaneView<string>): string[] => queryAllByRole(view.el, 'listitem').map((el) => el.textContent ?? '')
const refreshButton = (view: RemoteListPaneView<string>): HTMLButtonElement | null =>
  queryByRole(view.el, 'button', { name: /^Refresh / }) as HTMLButtonElement | null
const browseButton = (view: RemoteListPaneView<string>): HTMLButtonElement | null =>
  queryByRole(view.el, 'button', { name: 'Open things' }) as HTMLButtonElement | null

describe('the region', () => {
  it('is a region named after its list only while it shows one', () => {
    const { view, source } = harness()
    expect(queryByRole(view.el.parentElement!, 'region')).toBeNull()
    view.show(source())
    expect(getByRole(view.el.parentElement!, 'region', { name: 'Things pane' })).toBe(view.el)
    view.show(null)
    expect(queryByRole(view.el.parentElement!, 'region')).toBeNull()
  })
})

describe('content states, in branch order', () => {
  it('shows the unconfigured message at once — before, not instead of, a blank not-loaded frame — and fetches nothing', () => {
    const { view, fetches, source } = harness()
    view.show(
      source({
        fetch: null,
        browseURL: null,
        presentation: { unconfiguredState: { icon: 'layers-dot', title: 'No Board', message: 'Set one.' } },
      }),
    )
    getByText(view.el, 'No Board')
    getByText(view.el, 'Set one.')
    expect(q(view, '.codicon-layers-dot')).not.toBeNull()
    expect(fetches).toHaveLength(0)
    expect(queryByRole(view.el, 'progressbar', { name: 'Loading' })).toBeNull()
    expect(refreshButton(view)).toBeNull()
  })

  it('leaves the content blank before the first read, with the spinner and a disabled refresh button', () => {
    const { view, source } = harness()
    view.show(source())
    expect(q(view, '.remote-list__content')!.children).toHaveLength(0)
    expect(queryByRole(view.el, 'progressbar', { name: 'Loading' })).not.toBeNull()
    expect(refreshButton(view)!.disabled).toBe(true)
  })

  it('shows the empty state for an empty list, with no count badge', async () => {
    const { view, fetches, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: [] })
    await tick()
    getByText(view.el, 'No Things')
    expect(queryByText(view.el, /^n=/)).toBeNull()
    expect(queryByRole(view.el, 'progressbar', { name: 'Loading' })).toBeNull()
  })

  it('renders a row per item and the count label', async () => {
    const { view, fetches, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['one', 'two'] })
    await tick()
    expect(rows(view)).toEqual(['one', 'two'])
    expect(queryByText(view.el, 'n=2')).not.toBeNull()
    expect(refreshButton(view)!.disabled).toBe(false)
  })

  it('shows the fixed unavailable title with the read’s own message', async () => {
    const { view, fetches, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'unavailable', message: "Couldn't run gh. Is the GitHub CLI installed?" })
    await tick()
    getByText(view.el, 'Things Unavailable')
    getByText(view.el, "Couldn't run gh. Is the GitHub CLI installed?")
    expect(q(view, '.codicon-report')).not.toBeNull()
  })
})

describe('the header', () => {
  it('names the refresh button by the noun, and the browse button by its help once a link resolves', async () => {
    const { view, browses, source } = harness()
    view.show(source())
    expect(refreshButton(view)?.title).toBe('Refresh things')
    expect(browseButton(view)).toBeNull()
    browses[0]!.resolve('https://github.com/o/r/issues')
    await tick()
    const browse = browseButton(view)!
    expect(browse.title).toBe('Open things')
    browse.click()
    expect(opened).toEqual(['https://github.com/o/r/issues'])
  })

  it('shows the title and icon', () => {
    const { view, source } = harness()
    view.show(source())
    expect(getByRole(view.el, 'heading').textContent).toBe('Things')
    expect(getByRole(view.el, 'heading').parentElement!.querySelector('.codicon-issues')).not.toBeNull()
  })
})

describe('a rejected fetch', () => {
  it('ends loading and shows the unavailable state with the error text', async () => {
    const { view, source } = harness()
    view.show(source({ fetch: () => Promise.reject(new Error('bridge gone')) }))
    await tick()
    expect(queryByRole(view.el, 'progressbar', { name: 'Loading' })).toBeNull()
    expect(refreshButton(view)!.disabled).toBe(false)
    getByText(view.el, 'Things Unavailable')
    getByText(view.el, 'bridge gone')
  })
})

describe('refresh', () => {
  it('keeps the old list on screen, under the spinner, while a refetch runs', async () => {
    const { view, fetches, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['old'] })
    await tick()
    ;refreshButton(view)!.click()
    expect(fetches).toHaveLength(2)
    expect(rows(view)).toEqual(['old'])
    expect(queryByRole(view.el, 'progressbar', { name: 'Loading' })).not.toBeNull()
    fetches[1]!.resolve({ status: 'ok', items: ['new'] })
    await tick()
    expect(rows(view)).toEqual(['new'])
    expect(queryByRole(view.el, 'progressbar', { name: 'Loading' })).toBeNull()
  })

  it('refreshes on the foreground signal', async () => {
    const { view, fetches, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['a'] })
    await tick()
    for (const handler of refreshHandlers) handler()
    expect(fetches).toHaveLength(2)
  })

  it('does not re-resolve the browse link on a manual refresh', async () => {
    const { view, fetches, browses, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['a'] })
    browses[0]!.resolve('https://x/issues')
    await tick()
    view.refresh()
    expect(browses).toHaveLength(1)
  })

  it('does nothing for an unconfigured source', () => {
    const { view, fetches, source } = harness()
    view.show(source({ fetch: null, presentation: { unconfiguredState: { icon: 'x', title: 't', message: 'm' } } }))
    view.refresh()
    expect(fetches).toHaveLength(0)
  })
})

describe('the cache', () => {
  it('serves a list younger than its freshness window without fetching, and refetches once it is not', async () => {
    const { view, fetches, clock, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['cached'] })
    await tick()

    view.show(null)
    clock.now += REMOTE_LIST_FRESHNESS_MS - 1
    view.show(source())
    expect(fetches).toHaveLength(1)
    expect(rows(view)).toEqual(['cached'])

    view.show(null)
    clock.now += 1
    view.show(source())
    expect(fetches).toHaveLength(2)
  })

  it('never stores a failed read, and evicts the success stored before it', async () => {
    const { view, fetches, cache, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['a'] })
    await tick()
    view.refresh()
    fetches[1]!.resolve({ status: 'unavailable', message: 'gh failed' })
    await tick()
    expect(cache.items('id-1')).toBeNull()

    view.show(null)
    view.show(source())
    expect(fetches).toHaveLength(3)
  })

  it('evicts a stored success on a failure recorded directly', () => {
    const cache = new RemoteListCache(() => 0)
    cache.record('k', { status: 'ok', items: ['a'] })
    cache.record('k', { status: 'unavailable', message: 'x' })
    expect(cache.items('k')).toBeNull()
  })

  it('keeps a browse link for its own, longer window', async () => {
    const { view, fetches, browses, clock, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: [] })
    browses[0]!.resolve('https://x/issues')
    await tick()

    view.show(null)
    clock.now += BROWSE_URL_FRESHNESS_MS - 1
    view.show(source())
    expect(browses).toHaveLength(1)
    expect(browseButton(view)).not.toBeNull()

    view.show(null)
    clock.now += 1
    view.show(source())
    expect(browses).toHaveLength(2)
    expect(REMOTE_LIST_FRESHNESS_MS).toBe(300_000)
    expect(BROWSE_URL_FRESHNESS_MS).toBe(3_600_000)
  })
})

describe('an identity change', () => {
  it('drops a late read for the old identity when the new one is served from the cache', async () => {
    const { view, fetches, cache, source } = harness()
    cache.record('id-2', { status: 'ok', items: ['cached-b'] })
    view.show(source())
    view.show(source({ presentation: { identity: 'id-2' } }))
    expect(rows(view)).toEqual(['cached-b'])
    fetches[0]!.resolve({ status: 'ok', items: ['late-a'] })
    await tick()
    expect(rows(view)).toEqual(['cached-b'])
  })

  it('clears the old browse link, even when the new source has no browse resolver', async () => {
    const { view, fetches, browses, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: [] })
    browses[0]!.resolve('https://github.com/o/r/issues')
    await tick()
    expect(browseButton(view)).not.toBeNull()

    view.show(source({ presentation: { identity: 'id-2' } }))
    expect(browseButton(view)).toBeNull()

    view.show(
      source({
        fetch: null,
        browseURL: null,
        presentation: { identity: 'id-3', unconfiguredState: { icon: 'layers-dot', title: 'No Board', message: 'Set one.' } },
      }),
    )
    browses[1]!.resolve('https://github.com/o/r/issues')
    await tick()
    expect(browseButton(view)).toBeNull()
  })

  it('resets everything: the old list goes, and the old read landing late is dropped', async () => {
    const { view, fetches, browses, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['first'] })
    await tick()

    view.refresh()
    view.show(source({ presentation: { identity: 'id-2', title: 'Other' } }))
    expect(rows(view)).toEqual([])
    expect(q(view, '.remote-list__content')!.children).toHaveLength(0)
    expect(getByRole(view.el, 'heading').textContent).toBe('Other')
    expect(fetches).toHaveLength(3)
    expect(browses).toHaveLength(2)

    browses[0]!.resolve('https://old/issues')
    fetches[1]!.resolve({ status: 'ok', items: ['stale'] })
    await tick()
    expect(rows(view)).toEqual([])
    expect(browseButton(view)).toBeNull()

    fetches[2]!.resolve({ status: 'ok', items: ['second'] })
    await tick()
    expect(rows(view)).toEqual(['second'])
  })

  it('keeps state for a new source object with the same identity', async () => {
    const { view, fetches, source } = harness()
    view.show(source())
    fetches[0]!.resolve({ status: 'ok', items: ['kept'] })
    await tick()
    view.show(source())
    expect(fetches).toHaveLength(1)
    expect(rows(view)).toEqual(['kept'])
  })

  it('stops listening for the foreground signal on dispose', () => {
    const { view } = harness()
    expect(refreshHandlers.size).toBe(1)
    view.dispose()
    expect(refreshHandlers.size).toBe(0)
  })
})

describe('cappedCountLabel', () => {
  it('is exact below the limit and limit+ at or above it', () => {
    const label = cappedCountLabel(100)
    expect([99, 100, 137].map(label)).toEqual(['99', '100+', '100+'])
  })
})
