import { BROWSER_PARTITION, isLoadableURL } from '../shared/browserAddress.ts'
import { LINK_ROUTER_SCRIPT, opensOutside } from '../shared/pullRequestLinks.ts'

/**
 * The browser views' lockdown. The renderer's `<webview>` attributes are a request; this is what holds.
 * Electron objects are taken as the narrow shapes below so a test can hand in fakes.
 */

interface PreventableEvent {
  preventDefault(): void
}

/** Electron's `Input` for `before-input-event`, as far as ⌘L needs it. */
export interface KeyInput {
  type: string
  key: string
  meta: boolean
  control: boolean
  alt: boolean
  shift: boolean
}

export interface GuestContents {
  on(event: 'before-input-event', listener: (event: PreventableEvent, input: KeyInput) => void): void
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void
  loadURL(url: string): Promise<void>
  on(event: 'will-navigate' | 'will-redirect', listener: (event: PreventableEvent, url: string) => void): void
}

/** The Pull Request view's guest, as far as its link routing needs it. */
export interface PullRequestGuest {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void
  on(event: 'dom-ready', listener: () => void): void
  on(event: 'input-event', listener: (event: unknown, input: { type?: string }) => void): void
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: Array<{ code: string }>): Promise<unknown>
  getURL(): string
  loadURL(url: string): Promise<void>
}

/** What main can see of a would-be Pull Request guest before trusting the renderer's claim to it. */
export interface CandidateGuest extends PullRequestGuest {
  getType(): string
  readonly hostWebContents: { readonly id: number } | null
}

/** Any id but 0, the page's own world, and 999, Electron's preload world. */
const LINK_ROUTER_WORLD = 1001

/**
 * The page can call `window.open` with no click, and nothing in a guest blocks popups, so an outside
 * open needs a click or key press this recent, and uses it up. Otherwise a hostile page could open
 * system-browser tabs in a loop.
 */
const GESTURE_WINDOW_MS = 1_000
/** A real key press reaches the guest as `rawKeyDown`; `keyDown` is what a synthetic one sends. */
const GESTURES = new Set(['mouseUp', 'rawKeyDown', 'keyDown'])

export interface EmbedderContents {
  on(
    event: 'will-attach-webview',
    listener: (event: PreventableEvent, webPreferences: Record<string, unknown>, params: Record<string, unknown>) => void,
  ): void
  on(event: 'did-attach-webview', listener: (event: unknown, contents: GuestContents) => void): void
  send(channel: 'menu:focusAddressBar', checked: boolean): void
}

export interface BrowserSession {
  on(event: 'will-download', listener: (event: PreventableEvent) => void): void
  setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void): void
  setPermissionCheckHandler(handler: () => boolean): void
  readonly protocol: { handle(scheme: string, handler: (request: unknown) => Response): void }
}

function isWebURL(url: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Strips any preload and forces the hardened preferences. Refuses a non-web `src`, and any partition but the
 * browser's: a later `<webview>` that asks for another session must fail loudly, not join this one.
 */
export function hardenWebviewAttach(
  event: PreventableEvent,
  webPreferences: Record<string, unknown>,
  params: Record<string, unknown>,
): void {
  delete webPreferences.preload
  delete webPreferences.preloadURL
  webPreferences.nodeIntegration = false
  webPreferences.nodeIntegrationInSubFrames = false
  webPreferences.contextIsolation = true
  webPreferences.sandbox = true
  webPreferences.webSecurity = true
  webPreferences.allowRunningInsecureContent = false
  webPreferences.webviewTag = false
  const src = params.src
  if (typeof src !== 'string' || !isLoadableURL(src)) event.preventDefault()
  if (params.partition !== BROWSER_PARTITION) event.preventDefault()
  if (webPreferences.partition !== undefined && webPreferences.partition !== BROWSER_PARTITION) event.preventDefault()
}

/**
 * Popups never open a window; an http(s) one loads in place. ⌘L is
 * forwarded to the embedder: a focused guest takes every keystroke, and a menu accelerator would take ⌘L from
 * Monaco and the terminals too.
 */
export function guardGuest(contents: GuestContents, embedder: Pick<EmbedderContents, 'send'>): void {
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key.toLowerCase() !== 'l') return
    if (!input.meta || input.control || input.alt || input.shift) return
    event.preventDefault()
    embedder.send('menu:focusAddressBar', false)
  })
  contents.setWindowOpenHandler(({ url }) => {
    if (isWebURL(url)) void contents.loadURL(url).catch(() => undefined)
    return { action: 'deny' }
  })
  const blockOtherSchemes = (event: PreventableEvent, url: string): void => {
    if (!isLoadableURL(url)) event.preventDefault()
  }
  contents.on('will-navigate', blockOtherSchemes)
  contents.on('will-redirect', blockOtherSchemes)
}

const routed = new WeakSet<PullRequestGuest>()

/**
 * Replaces `guardGuest`'s open handler: a popup that leaves the PR goes to the default browser, one per
 * user gesture, and any other loads in place as before. The router is installed at once, since the
 * first page may already be up, and again on every page after it. It lives in an isolated world, where
 * the page cannot reach it. A second call for the same guest does nothing.
 */
export function routePullRequestLinks(contents: PullRequestGuest, openExternal: (url: string) => void, now: () => number = Date.now): void {
  if (routed.has(contents)) return
  routed.add(contents)
  let gestureAt = -Infinity
  contents.on('input-event', (_event, input) => {
    if (input.type !== undefined && GESTURES.has(input.type)) gestureAt = now()
  })
  contents.setWindowOpenHandler(({ url }) => {
    if (!isWebURL(url)) return { action: 'deny' }
    if (!opensOutside(url, contents.getURL())) {
      void contents.loadURL(url).catch(() => undefined)
    } else if (now() - gestureAt <= GESTURE_WINDOW_MS) {
      gestureAt = -Infinity
      openExternal(url)
    }
    return { action: 'deny' }
  })
  const install = (): void =>
    void contents.executeJavaScriptInIsolatedWorld(LINK_ROUTER_WORLD, [{ code: LINK_ROUTER_SCRIPT }]).catch(() => undefined)
  contents.on('dom-ready', install)
  install()
}

/** Routes `guest` only when it is a `<webview>` hosted by `senderID`: a window may re-route only its own guests. */
export function routeOwnGuest(senderID: number, guest: CandidateGuest | undefined, openExternal: (url: string) => void): boolean {
  if (guest === undefined || guest.getType() !== 'webview' || guest.hostWebContents?.id !== senderID) return false
  routePullRequestLinks(guest, openExternal)
  return true
}

/**
 * Every download cancelled and every permission denied, for the browser partition only. `file:` is refused at
 * the protocol layer, which every request passes through — a `loadURL`, a `src` change, history, a subframe —
 * where `will-navigate` sees only renderer-initiated navigations.
 */
export function guardBrowserSession(session: BrowserSession): void {
  session.protocol.handle('file', () => new Response('', { status: 403 }))
  session.on('will-download', (event) => event.preventDefault())
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
}

export function guardEmbedder(contents: EmbedderContents): void {
  contents.on('will-attach-webview', hardenWebviewAttach)
  contents.on('did-attach-webview', (_event, guest) => guardGuest(guest, contents))
}
