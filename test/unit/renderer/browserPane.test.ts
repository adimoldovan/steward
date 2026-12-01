import { afterEach, describe, expect, it } from 'vitest'
import { BrowserPaneView, WebviewGuest } from '../../../src/renderer/browserPane.ts'
import { BrowserController, type GuestEvents } from '../../../src/renderer/browserController.ts'
import { FakeGuest } from '../helpers/fakeGuest.ts'
import { getByRole } from '../helpers/query.ts'

const noEvents: GuestEvents = {
  didStartNavigation: () => undefined,
  didNavigate: () => undefined,
  didFailLoad: () => undefined,
  loadingChanged: () => undefined,
}

/** Stands in for the methods Electron adds to a `<webview>`, which happy-dom's element lacks. */
function guestWithMethods(): { guest: WebviewGuest; calls: string[] } {
  const guest = new WebviewGuest(noEvents)
  const calls: string[] = []
  Object.assign(guest.el, {
    setUserAgent: (userAgent: string) => calls.push(`setUserAgent ${userAgent}`),
    reload: () => calls.push('reload'),
  })
  return { guest, calls }
}

describe('WebviewGuest user agent', () => {
  it('applies a user agent chosen before dom-ready once the guest is ready, and reloads with it', () => {
    const { guest, calls } = guestWithMethods()
    guest.setUserAgent('Custom/1.0')
    expect(guest.el.getAttribute('useragent')).toBe('Custom/1.0')
    expect(calls).toEqual([])

    guest.el.dispatchEvent(new Event('dom-ready'))
    expect(calls).toEqual(['setUserAgent Custom/1.0', 'reload'])

    guest.el.dispatchEvent(new Event('dom-ready'))
    expect(calls).toHaveLength(2)
  })

  it('restores the default agent chosen before dom-ready', () => {
    const { guest, calls } = guestWithMethods()
    guest.setUserAgent('Custom/1.0')
    guest.setUserAgent(null)
    expect(guest.el.hasAttribute('useragent')).toBe(false)
    guest.el.dispatchEvent(new Event('dom-ready'))
    expect(calls).toEqual([`setUserAgent ${navigator.userAgent}`, 'reload'])
  })

  it('does nothing at dom-ready when no agent was chosen, and sets one directly once ready', () => {
    const { guest, calls } = guestWithMethods()
    guest.el.dispatchEvent(new Event('dom-ready'))
    expect(calls).toEqual([])
    guest.setUserAgent('Later/2.0')
    expect(calls).toEqual(['setUserAgent Later/2.0'])
  })
})

describe('WebviewGuest link routing', () => {
  const bridge = window as unknown as { steward?: unknown }
  afterEach(() => {
    delete bridge.steward
  })

  function marks(routesLinksOut: boolean): number[] {
    const sent: number[] = []
    bridge.steward = { browser: { routePullRequestLinks: (id: number) => sent.push(id) } }
    const guest = new WebviewGuest(noEvents, routesLinksOut)
    Object.assign(guest.el, { getWebContentsId: () => 42 })
    guest.el.dispatchEvent(new Event('dom-ready'))
    guest.el.dispatchEvent(new Event('dom-ready'))
    return sent
  }

  it('asks main to route a PR guest once, at its first dom-ready', () => {
    expect(marks(true)).toEqual([42])
  })

  it('never asks for the Browser view’s guest', () => {
    expect(marks(false)).toEqual([])
  })
})

describe('BrowserPaneView failure alert', () => {
  it('keeps the alert’s nodes while the same failure shows, so a screen reader reads it once', () => {
    const controller = new BrowserController((events) => new FakeGuest(events), 'https://example.com')
    const pane = new BrowserPaneView(controller)
    controller.didFailLoad(-105, 'Name not resolved')
    const alert = getByRole(pane.el, 'alert')
    const title = getByRole(alert, 'heading')
    const retry = getByRole(alert, 'button', { name: 'Try Again' }) as HTMLButtonElement

    controller.loadingChanged(true)
    controller.editAddress('not a url')
    expect(getByRole(alert, 'heading')).toBe(title)
    expect(retry.disabled).toBe(true)
    controller.editAddress('https://example.com')
    expect(retry.disabled).toBe(false)

    controller.load('https://example.com')
    controller.didStartNavigation()
    controller.didFailLoad(-105, 'Name not resolved')
    const retried = getByRole(alert, 'heading')
    expect(retried).not.toBe(title)

    controller.didFailLoad(-106, 'Internet disconnected')
    expect(getByRole(alert, 'heading')).not.toBe(retried)
    pane.dispose()
  })

  it('rebuilds the alert when the same address is rejected again', () => {
    const controller = new BrowserController((events) => new FakeGuest(events), 'https://example.com')
    const pane = new BrowserPaneView(controller)
    controller.load('file:///x')
    const alert = getByRole(pane.el, 'alert')
    const first = getByRole(alert, 'button', { name: 'Dismiss' })
    controller.load('file:///x')
    expect(getByRole(alert, 'button', { name: 'Dismiss' })).not.toBe(first)
    pane.dispose()
  })
})
