import { afterEach, describe, expect, it } from 'vitest'
import { WebviewGuest } from '../../../src/renderer/browserPane.ts'
import type { GuestEvents } from '../../../src/renderer/browserController.ts'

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
  const bridge = window as unknown as { stewardx?: unknown }
  afterEach(() => {
    delete bridge.stewardx
  })

  function marks(routesLinksOut: boolean): number[] {
    const sent: number[] = []
    bridge.stewardx = { browser: { routePullRequestLinks: (id: number) => sent.push(id) } }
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
