import { BROWSER_PARTITION, isLoadableURL } from '../shared/browserAddress.ts'

/**
 * The browser views' lockdown. The renderer's `<webview>` attributes are a request; this is what holds.
 * Electron objects are taken as the narrow shapes below so a test can hand in fakes.
 */

interface PreventableEvent {
  preventDefault(): void
}

export interface GuestContents {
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
}

export interface BrowserSession {
  on(event: 'will-download', listener: (event: PreventableEvent) => void): void
  setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void): void
  setPermissionCheckHandler(handler: () => boolean): void
}

function isWebURL(url: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

/** Strips any preload, forces the hardened preferences and the one partition, and refuses a non-web `src`. */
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
  webPreferences.partition = BROWSER_PARTITION
  params.partition = BROWSER_PARTITION
  const src = params.src
  if (typeof src !== 'string' || !isLoadableURL(src)) event.preventDefault()
}

/** Popups never open a window; an http(s) one loads in place, as the Swift's `createWebViewWith` did. */
export function guardGuest(contents: GuestContents): void {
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

/** Every download cancelled and every permission denied, for the browser partition only. */
export function guardBrowserSession(session: BrowserSession): void {
  session.on('will-download', (event) => event.preventDefault())
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setPermissionCheckHandler(() => false)
}

export function guardEmbedder(contents: EmbedderContents): void {
  contents.on('will-attach-webview', hardenWebviewAttach)
  contents.on('did-attach-webview', (_event, guest) => guardGuest(guest))
}
