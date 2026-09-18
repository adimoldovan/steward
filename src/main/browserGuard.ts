import { BROWSER_PARTITION, isLoadableURL } from '../shared/browserAddress.ts'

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
 * Popups never open a window; an http(s) one loads in place, as the Swift's `createWebViewWith` did. ⌘L is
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
