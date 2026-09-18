import { describe, expect, it } from 'vitest'
import {
  BrowserController,
  DEVICE_VIEWPORTS,
  ERR_ABORTED,
  RESIZE_BASE,
  resizedViewport,
  syncPullRequestBrowser,
  USER_AGENT_PRESETS,
  userAgentMenuValue,
  viewportLabel,
  viewportMenuValue,
  viewportPreset,
} from '../../../src/renderer/browserController.ts'
import { fakeGuests, type FakeGuest } from '../helpers/fakeGuest.ts'

function controller(defaultURL?: string): { c: BrowserController; guests: FakeGuest[] } {
  const { guests, create } = fakeGuests()
  return { c: new BrowserController(create, defaultURL), guests }
}

function preset(name: string) {
  const found = USER_AGENT_PRESETS.find((candidate) => candidate.name === name)
  if (found === undefined) throw new Error(name)
  return found
}

describe('BrowserController loading', () => {
  it('makes no guest until something needs one', () => {
    const { c, guests } = controller()
    expect(c.hasGuest).toBe(false)
    expect(guests).toHaveLength(0)
  })

  it('loads the opening address once, however often it is shown', () => {
    const { c, guests } = controller('localhost:3000')
    c.loadInitialIfNeeded()
    c.loadInitialIfNeeded()
    expect(guests).toHaveLength(1)
    expect(guests[0]!.calls).toEqual(['load http://localhost:3000/'])
  })

  it('takes a new default URL before the first load', () => {
    const { c, guests } = controller()
    c.updateDefaultURLIfUnloaded('http://localhost:5173')
    expect(c.urlString).toBe('http://localhost:5173')
    c.loadInitialIfNeeded()
    expect(guests[0]!.calls).toEqual(['load http://localhost:5173/'])
  })

  it('ignores a new default URL after the first load', () => {
    const { c } = controller('http://localhost:3000')
    c.loadInitialIfNeeded()
    c.updateDefaultURLIfUnloaded('http://localhost:9999')
    expect(c.urlString).toBe('http://localhost:3000')
  })

  it('writes the canonical address back into the field on submit', () => {
    const { c, guests } = controller()
    c.editAddress('localhost:3000')
    c.submitAddress()
    expect(c.urlString).toBe('http://localhost:3000/')
    expect(guests[0]!.calls).toEqual(['load http://localhost:3000/'])
  })

  it('does not let a navigation rewrite the field while it has focus', () => {
    const { c } = controller()
    c.loadInitialIfNeeded()
    c.isAddressBarFocused = true
    c.editAddress('exam')
    c.didNavigate('http://redirected.test/')
    expect(c.urlString).toBe('exam')
    c.isAddressBarFocused = false
    c.didNavigate('http://redirected.test/')
    expect(c.urlString).toBe('http://redirected.test/')
  })

  it('mirrors the guest history on a navigation and on a loading change', () => {
    const { c, guests } = controller()
    c.loadInitialIfNeeded()
    guests[0]!.back = true
    c.didNavigate('http://a.test/')
    expect(c.canGoBack).toBe(true)
    guests[0]!.forward = true
    c.loadingChanged(false)
    expect(c.canGoForward).toBe(true)
  })
})

describe('BrowserController load failures', () => {
  it('shows a rejected address with its own title and message', () => {
    const { c, guests } = controller()
    c.load('file:///etc/hosts')
    expect(c.loadError).toEqual({
      kind: 'address',
      title: 'Not a Valid Address',
      message: 'StewardX can’t open “file:///etc/hosts”.',
    })
    expect(guests).toHaveLength(0)
  })

  it('caps the quoted address at 80 characters and collapses its whitespace', () => {
    const { c } = controller()
    c.load(`${'x'.repeat(500)} y`)
    expect(c.addressError).toBe(`StewardX can’t open “${'x'.repeat(80)}…”.`)
    c.load(' foo bar\n\tbaz ')
    expect(c.addressError).toBe('StewardX can’t open “foo bar baz”.')
  })

  it('clears the address error on a blank submit rather than reporting one', () => {
    const { c } = controller()
    c.load('file:///x')
    c.load('   ')
    expect(c.loadError).toBeNull()
  })

  it('clears both errors on a valid load', () => {
    const { c } = controller()
    c.loadInitialIfNeeded()
    c.didFailLoad(-102, 'net::ERR_CONNECTION_REFUSED')
    c.load('file:///x')
    c.load('http://ok.test')
    expect(c.addressError).toBeNull()
    expect(c.navigationError).toBeNull()
  })

  it('titles a navigation failure with Chromium’s own description and makes it retryable', () => {
    const { c } = controller()
    c.loadInitialIfNeeded()
    c.didFailLoad(-102, 'ERR_CONNECTION_REFUSED')
    expect(c.loadError).toEqual({ kind: 'navigation', title: 'Can’t Load Page', message: 'ERR_CONNECTION_REFUSED' })
    expect(c.canRetry).toBe(true)
  })

  it('ignores a superseded load', () => {
    const { c } = controller()
    c.loadInitialIfNeeded()
    c.didFailLoad(ERR_ABORTED, 'ERR_ABORTED')
    expect(c.loadError).toBeNull()
  })

  it('clears a navigation failure when a new navigation starts, and not on an address edit', () => {
    const { c } = controller()
    c.loadInitialIfNeeded()
    c.didFailLoad(-105, 'ERR_NAME_NOT_RESOLVED')
    c.isAddressBarFocused = true
    c.editAddress('example.org')
    expect(c.navigationError).toBe('ERR_NAME_NOT_RESOLVED')
    expect(c.canRetry).toBe(true)
    c.editAddress('')
    expect(c.canRetry).toBe(false)
    c.didStartNavigation()
    expect(c.navigationError).toBeNull()
  })

  it('puts a rejected address over a navigation failure, and dismissing it uncovers that failure', () => {
    const { c } = controller()
    c.loadInitialIfNeeded()
    c.didFailLoad(-102, 'ERR_CONNECTION_REFUSED')
    c.load('javascript:alert(1)')
    expect(c.loadError?.kind).toBe('address')
    c.dismissAddressError()
    expect(c.loadError?.kind).toBe('navigation')
  })

  it('dismissing restores the loaded address, or the requested one when nothing committed', () => {
    const { c, guests } = controller()
    c.load('http://requested.test')
    c.editAddress('garbage://')
    c.load('mailto:a@b.com')
    c.dismissAddressError()
    expect(c.urlString).toBe('http://requested.test/')
    guests[0]!.url = 'http://committed.test/'
    c.load('data:text/html,hi')
    c.dismissAddressError()
    expect(c.urlString).toBe('http://committed.test/')
  })

  it('an edit clears the address error only while the field has focus', () => {
    const { c } = controller()
    c.load('file:///x')
    c.editAddress('file:///y')
    expect(c.addressError).not.toBeNull()
    c.isAddressBarFocused = true
    c.editAddress('file:///z')
    expect(c.addressError).toBeNull()
  })

  for (const action of ['goBack', 'goForward', 'reloadOrStop'] as const) {
    it(`${action} clears the address error`, () => {
      const { c, guests } = controller()
      c.loadInitialIfNeeded()
      c.load('file:///x')
      c[action]()
      expect(c.addressError).toBeNull()
      expect(guests[0]!.calls.at(-1)).toBe(action === 'reloadOrStop' ? 'reload' : action)
    })
  }

  it('stops a load in progress without clearing the address error', () => {
    const { c, guests } = controller()
    c.loadInitialIfNeeded()
    c.loadingChanged(true)
    c.load('file:///x')
    c.reloadOrStop()
    expect(guests[0]!.calls.at(-1)).toBe('stop')
    expect(c.addressError).not.toBeNull()
  })

  it('choosing a user agent clears the address error', () => {
    const { c } = controller()
    c.load('file:///x')
    c.setUserAgent(preset('Chrome — macOS'))
    expect(c.addressError).toBeNull()
  })
})

describe('BrowserController user agent and viewport', () => {
  it('reloads after setting a user agent, and Default clears the override', () => {
    const { c, guests } = controller()
    c.loadInitialIfNeeded()
    c.setUserAgent(preset('Safari — iPhone'))
    expect(c.userAgentName).toBe('Safari — iPhone')
    expect(guests[0]!.calls.slice(1)).toEqual([`userAgent ${preset('Safari — iPhone').userAgent}`, 'reload'])
    c.setUserAgent(preset('Default'))
    expect(guests[0]!.calls.slice(-2)).toEqual(['userAgent default', 'reload'])
  })

  it('resizes the viewport without touching the guest', () => {
    const { c, guests } = controller()
    c.loadInitialIfNeeded()
    const before = [...guests[0]!.calls]
    c.setViewport({ width: 375, height: 667 })
    expect(c.viewport).toEqual({ width: 375, height: 667 })
    expect(guests[0]!.calls).toEqual(before)
  })

  it('keeps the preset strings and sizes verbatim', () => {
    expect(USER_AGENT_PRESETS.map((p) => [p.name, p.userAgent])).toEqual([
      ['Default', null],
      ['Safari — iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'],
      ['Safari — iPad', 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'],
      ['Chrome — macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'],
      ['Firefox — macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0'],
      ['Edge — macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0'],
    ])
    expect(DEVICE_VIEWPORTS.map((d) => [d.name, d.size === null ? null : `${d.size.width}x${d.size.height}`])).toEqual([
      ['Full Width', null],
      ['iPhone SE', '375x667'],
      ['iPhone 15', '393x852'],
      ['iPhone 15 Pro Max', '430x932'],
      ['iPad mini', '744x1133'],
      ['iPad Pro 11"', '834x1194'],
    ])
  })

  it('labels the menus: icon only at the default, the value once overridden', () => {
    expect(userAgentMenuValue('Default')).toBeNull()
    expect(userAgentMenuValue('Firefox — macOS')).toBe('Firefox — macOS')
    expect(viewportMenuValue(null)).toBeNull()
    expect(viewportMenuValue({ width: 393, height: 852 })).toBe('iPhone 15')
    expect(viewportMenuValue({ width: 500, height: 600 })).toBe('500 × 600')
    expect(viewportLabel(null)).toBe('Full Width')
    expect(viewportPreset({ width: 500, height: 600 })).toBeNull()
    expect(viewportPreset(null)?.name).toBe('Full Width')
  })

  it('clamps a free resize to 240 × 240, relative to the size the drag began at', () => {
    expect(RESIZE_BASE).toEqual({ width: 400, height: 700 })
    expect(resizedViewport(RESIZE_BASE, 10.4, -20.6)).toEqual({ width: 410, height: 679 })
    expect(resizedViewport(RESIZE_BASE, -1000, -1000)).toEqual({ width: 240, height: 240 })
    expect(resizedViewport({ width: 375, height: 667 }, -134, 0)).toEqual({ width: 241, height: 667 })
  })
})

describe('syncPullRequestBrowser', () => {
  it('only seeds the address before the first load', () => {
    const { c, guests } = controller()
    syncPullRequestBrowser(c, null, 'https://github.com/o/r/pull/1')
    expect(c.urlString).toBe('https://github.com/o/r/pull/1')
    expect(guests).toHaveLength(0)
  })

  it('navigates to a changed PR after the first load', () => {
    const { c, guests } = controller('https://github.com/o/r/pull/1')
    c.loadInitialIfNeeded()
    syncPullRequestBrowser(c, 'https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2')
    expect(guests[0]!.calls).toEqual(['load https://github.com/o/r/pull/1', 'load https://github.com/o/r/pull/2'])
  })

  it('does nothing for an unchanged PR', () => {
    const { c, guests } = controller('https://github.com/o/r/pull/1')
    c.loadInitialIfNeeded()
    syncPullRequestBrowser(c, 'https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/1')
    expect(guests[0]!.calls).toHaveLength(1)
  })

  it('leaves the page alone when the PR goes away', () => {
    const { c, guests } = controller('https://github.com/o/r/pull/1')
    c.loadInitialIfNeeded()
    syncPullRequestBrowser(c, 'https://github.com/o/r/pull/1', null)
    expect(c.urlString).toBe('https://github.com/o/r/pull/1')
    expect(guests[0]!.calls).toHaveLength(1)
  })
})
