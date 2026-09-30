import type { BrowserGuest, GuestEvents } from '../../../src/renderer/browserController.ts'

/** A browser guest that records what it is asked and lets a test play the guest's events back. */
export class FakeGuest implements BrowserGuest {
  readonly calls: string[] = []
  back = false
  forward = false
  url: string | null = null

  constructor(
    readonly events: GuestEvents,
    readonly routesLinksOut = false,
  ) {}

  load(url: string): void {
    this.calls.push(`load ${url}`)
  }

  reload(): void {
    this.calls.push('reload')
  }

  stop(): void {
    this.calls.push('stop')
  }

  goBack(): void {
    this.calls.push('goBack')
  }

  goForward(): void {
    this.calls.push('goForward')
  }

  canGoBack(): boolean {
    return this.back
  }

  canGoForward(): boolean {
    return this.forward
  }

  currentURL(): string | null {
    return this.url
  }

  setUserAgent(userAgent: string | null): void {
    this.calls.push(`userAgent ${userAgent ?? 'default'}`)
  }
}

export function fakeGuests(): { guests: FakeGuest[]; create: (events: GuestEvents, routesLinksOut?: boolean) => FakeGuest } {
  const guests: FakeGuest[] = []
  return {
    guests,
    create: (events, routesLinksOut) => {
      const guest = new FakeGuest(events, routesLinksOut)
      guests.push(guest)
      return guest
    },
  }
}
