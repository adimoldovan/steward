import { addressErrorMessage, BLANK_URL, normalizedURL } from '../shared/browserAddress.ts'

/** `UserAgentPreset` (`BrowserPane.swift:293-331`). `null` is Chromium's own user agent. */
export interface UserAgentPreset {
  readonly name: string
  readonly userAgent: string | null
}

export const USER_AGENT_PRESETS: readonly UserAgentPreset[] = [
  { name: 'Default', userAgent: null },
  {
    name: 'Safari — iPhone',
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  {
    name: 'Safari — iPad',
    userAgent:
      'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  {
    name: 'Chrome — macOS',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  },
  {
    name: 'Firefox — macOS',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0',
  },
  {
    name: 'Edge — macOS',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0',
  },
]

export interface ViewportSize {
  readonly width: number
  readonly height: number
}

/** `DeviceViewport` (`BrowserPane.swift:333-359`): CSS px, portrait. `null` fills the pane. */
export interface DeviceViewport {
  readonly name: string
  readonly size: ViewportSize | null
}

export const DEVICE_VIEWPORTS: readonly DeviceViewport[] = [
  { name: 'Full Width', size: null },
  { name: 'iPhone SE', size: { width: 375, height: 667 } },
  { name: 'iPhone 15', size: { width: 393, height: 852 } },
  { name: 'iPhone 15 Pro Max', size: { width: 430, height: 932 } },
  { name: 'iPad mini', size: { width: 744, height: 1133 } },
  { name: 'iPad Pro 11"', size: { width: 834, height: 1194 } },
]

export const MIN_VIEWPORT_PX = 240
/** Where a free resize starts from when no viewport is set yet (`BrowserPane.swift:672`). */
export const RESIZE_BASE: ViewportSize = { width: 400, height: 700 }

export function sameSize(a: ViewportSize | null, b: ViewportSize | null): boolean {
  return a === b || (a !== null && b !== null && a.width === b.width && a.height === b.height)
}

export function viewportPreset(size: ViewportSize | null): DeviceViewport | null {
  return DEVICE_VIEWPORTS.find((device) => sameSize(device.size, size)) ?? null
}

/** A device name, `W × H` for a free-resized size, or `Full Width`. */
export function viewportLabel(size: ViewportSize | null): string {
  if (size === null) return 'Full Width'
  return viewportPreset(size)?.name ?? `${size.width} × ${size.height}`
}

/** The nav bar menus show their value only once it is overridden; at the default they are icon-only. */
export function userAgentMenuValue(name: string): string | null {
  return name === 'Default' ? null : name
}

export function viewportMenuValue(size: ViewportSize | null): string | null {
  return size === null ? null : viewportLabel(size)
}

/** The drag handle: relative to the size when the drag began, clamped to the 240 × 240 minimum. */
export function resizedViewport(base: ViewportSize, dx: number, dy: number): ViewportSize {
  return {
    width: Math.max(MIN_VIEWPORT_PX, Math.round(base.width + dx)),
    height: Math.max(MIN_VIEWPORT_PX, Math.round(base.height + dy)),
  }
}

export type LoadFailure =
  | { readonly kind: 'navigation'; readonly title: string; readonly message: string }
  | { readonly kind: 'address'; readonly title: string; readonly message: string }

/** Chromium's `ERR_ABORTED`: a load superseded by another, which the Swift filters as `NSURLErrorCancelled`. */
export const ERR_ABORTED = -3

/** What the controller drives. The `<webview>` adapter in `browserPane.ts` is the production one. */
export interface BrowserGuest {
  /** The element to mount, when the guest has one. */
  readonly el?: HTMLElement
  load(url: string): void
  reload(): void
  stop(): void
  goBack(): void
  goForward(): void
  canGoBack(): boolean
  canGoForward(): boolean
  /** The committed URL, or `null` when nothing ever committed. */
  currentURL(): string | null
  setUserAgent(userAgent: string | null): void
}

/** The guest's events, handed to the factory so it can report them. */
export interface GuestEvents {
  didStartNavigation(): void
  didNavigate(url: string): void
  didFailLoad(errorCode: number, errorDescription: string): void
  loadingChanged(isLoading: boolean): void
}

/**
 * `BrowserController` (`BrowserPane.swift:19-289`): one per view per workspace, retained for the app's
 * lifetime. The guest is made on first use, so a workspace whose browser is never shown starts no guest.
 */
export class BrowserController implements GuestEvents {
  urlString: string
  canGoBack = false
  canGoForward = false
  isLoading = false
  navigationError: string | null = null
  addressError: string | null = null
  userAgentName = 'Default'
  viewport: ViewportSize | null = null
  /** While true, a navigation does not rewrite `urlString` under the reader's caret. */
  isAddressBarFocused = false
  hasLoadedInitial = false

  private guestInstance: BrowserGuest | null = null
  private requestedAddress: string | null = null
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly createGuest: (events: GuestEvents) => BrowserGuest,
    defaultURL: string = BLANK_URL,
  ) {
    this.urlString = defaultURL
  }

  get hasGuest(): boolean {
    return this.guestInstance !== null
  }

  get guest(): BrowserGuest {
    this.guestInstance ??= this.createGuest(this)
    return this.guestInstance
  }

  /** A fresh address rejection covers a standing navigation failure; dismissing it uncovers that one. */
  get loadError(): LoadFailure | null {
    if (this.addressError !== null) return { kind: 'address', title: 'Not a Valid Address', message: this.addressError }
    if (this.navigationError !== null) {
      return { kind: 'navigation', title: 'Can’t Load Page', message: this.navigationError }
    }
    return null
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  loadInitialIfNeeded(): void {
    if (this.hasLoadedInitial) return
    this.hasLoadedInitial = true
    this.load(this.urlString)
  }

  /** Seed-once: honoured only until the first load, so a page the reader navigated to is never replaced. */
  updateDefaultURLIfUnloaded(url: string): void {
    if (this.hasLoadedInitial || url === this.urlString) return
    this.urlString = url
    this.changed()
  }

  /** Writes the canonical form back first: the focus gate would otherwise leave the typed text showing. */
  submitAddress(): void {
    const url = normalizedURL(this.urlString)
    if (url !== null) this.urlString = url
    this.load(this.urlString)
  }

  load(raw: string): void {
    const url = normalizedURL(raw)
    if (url === null) {
      // Cleared first, so the failure overlay sees a new failure and reads the same message again.
      this.addressError = null
      this.changed()
      this.addressError = addressErrorMessage(raw)
      this.changed()
      return
    }
    this.addressError = null
    this.navigationError = null
    this.requestedAddress = url
    this.guest.load(url)
    this.changed()
  }

  /** The reader's own edit of the address bar. Gated on focus, so a page navigating itself does not count. */
  editAddress(text: string): void {
    this.urlString = text
    if (this.isAddressBarFocused) this.addressError = null
    this.changed()
  }

  clearAddressError(): void {
    if (this.addressError === null) return
    this.addressError = null
    this.changed()
  }

  /** Puts back the address the guest is pointed at, or the one last requested when nothing committed. */
  dismissAddressError(): void {
    this.addressError = null
    const pointedAt = (this.guestInstance?.currentURL() ?? null) || this.requestedAddress
    if (pointedAt !== null) this.urlString = pointedAt
    this.changed()
  }

  /** Reloads, so the site re-evaluates the new user agent. */
  setUserAgent(preset: UserAgentPreset): void {
    this.addressError = null
    this.guest.setUserAgent(preset.userAgent)
    this.userAgentName = preset.name
    this.guest.reload()
    this.changed()
  }

  /** A live resize, never a navigation. */
  setViewport(size: ViewportSize | null): void {
    this.viewport = size
    this.changed()
  }

  goBack(): void {
    this.addressError = null
    this.guest.goBack()
    this.changed()
  }

  goForward(): void {
    this.addressError = null
    this.guest.goForward()
    this.changed()
  }

  /** Stopping is not navigating, so it leaves an address error standing. */
  reloadOrStop(): void {
    if (this.isLoading) {
      this.guest.stop()
    } else {
      this.addressError = null
      this.guest.reload()
    }
    this.changed()
  }

  /** Try Again: disabled once the address that failed no longer normalises. */
  get canRetry(): boolean {
    return normalizedURL(this.urlString) !== null
  }

  didStartNavigation(): void {
    this.navigationError = null
    this.changed()
  }

  didNavigate(url: string): void {
    if (!this.isAddressBarFocused) this.urlString = url
    this.syncHistory()
    this.changed()
  }

  didFailLoad(errorCode: number, errorDescription: string): void {
    if (errorCode === ERR_ABORTED) return
    this.navigationError = errorDescription
    this.changed()
  }

  loadingChanged(isLoading: boolean): void {
    this.isLoading = isLoading
    this.syncHistory()
    this.changed()
  }

  private syncHistory(): void {
    const guest = this.guestInstance
    if (guest === null) return
    this.canGoBack = guest.canGoBack()
    this.canGoForward = guest.canGoForward()
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener()
  }
}

/**
 * `syncPullRequestBrowser` (`FileViewerView.swift:264-274`), run on each push of the PR map. An unchanged
 * URL, or a PR gone, does nothing here — leaving the view is the viewer's. Before the view's first load a
 * new URL only seeds the address; after it, the new URL navigates.
 */
export function syncPullRequestBrowser(controller: BrowserController, previous: string | null, next: string | null): void {
  if (next === previous || next === null) return
  if (controller.hasLoadedInitial) controller.load(next)
  else controller.updateDefaultURLIfUnloaded(next)
}
