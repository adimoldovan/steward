import { describe, expect, it } from 'vitest'
import {
  guardBrowserSession,
  guardEmbedder,
  guardGuest,
  hardenWebviewAttach,
  routeOwnGuest,
  routePullRequestLinks,
  type BrowserSession,
  type EmbedderContents,
  type GuestContents,
  type KeyInput,
} from '../../../src/main/browserGuard.ts'

function event(): { preventDefault(): void; prevented: boolean } {
  return {
    prevented: false,
    preventDefault() {
      this.prevented = true
    },
  }
}

class FakeGuestContents implements GuestContents {
  openHandler: ((details: { url: string }) => { action: 'deny' }) | null = null
  readonly loads: string[] = []
  readonly listeners = new Map<string, (event: { preventDefault(): void }, url: string) => void>()
  inputListener: ((event: { preventDefault(): void }, input: KeyInput) => void) | null = null

  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void {
    this.openHandler = handler
  }

  loadURL(url: string): Promise<void> {
    this.loads.push(url)
    return Promise.resolve()
  }

  on(name: string, listener: (event: { preventDefault(): void }, arg: never) => void): void {
    if (name === 'before-input-event') this.inputListener = listener as never
    else this.listeners.set(name, listener as never)
  }
}

describe('hardenWebviewAttach', () => {
  it('strips any preload and forces every hardened preference and the partition', () => {
    const prefs: Record<string, unknown> = {
      preload: '/evil.js',
      preloadURL: 'file:///evil.js',
      nodeIntegration: true,
      nodeIntegrationInSubFrames: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      allowRunningInsecureContent: true,
      webviewTag: true,
      partition: 'persist:stewardx-browser',
    }
    const params: Record<string, unknown> = { src: 'http://localhost:3000/', partition: 'persist:stewardx-browser' }
    const e = event()
    hardenWebviewAttach(e, prefs, params)
    expect(prefs).toEqual({
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      partition: 'persist:stewardx-browser',
    })
    expect(e.prevented).toBe(false)
  })

  it('refuses any partition but the browser’s, rather than moving the guest into it', () => {
    for (const [prefs, params] of [
      [{}, { src: 'http://a.test/', partition: 'persist:preview' }],
      [{}, { src: 'http://a.test/' }],
      [{ partition: 'persist:preview' }, { src: 'http://a.test/', partition: 'persist:stewardx-browser' }],
    ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
      const asked = [prefs.partition, params.partition]
      const e = event()
      hardenWebviewAttach(e, prefs, params)
      expect(e.prevented, JSON.stringify(asked)).toBe(true)
      expect([prefs.partition, params.partition]).toEqual(asked)
    }
  })

  it('admits http, https and about:blank sources', () => {
    for (const src of ['http://a.test/', 'https://a.test/', 'about:blank']) {
      const e = event()
      hardenWebviewAttach(e, {}, { src, partition: 'persist:stewardx-browser' })
      expect(e.prevented, src).toBe(false)
    }
  })

  it('refuses a file, javascript, data or missing source', () => {
    for (const src of ['file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,hi', '', undefined]) {
      const e = event()
      hardenWebviewAttach(e, {}, { src, partition: 'persist:stewardx-browser' })
      expect(e.prevented, String(src)).toBe(true)
    }
  })
})

describe('guardGuest', () => {
  it('denies every popup and loads an http(s) one in place', async () => {
    const guest = new FakeGuestContents()
    guardGuest(guest, { send: () => undefined })
    expect(guest.openHandler!({ url: 'https://popup.test/' })).toEqual({ action: 'deny' })
    expect(guest.openHandler!({ url: 'file:///etc/hosts' })).toEqual({ action: 'deny' })
    expect(guest.openHandler!({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' })
    await Promise.resolve()
    expect(guest.loads).toEqual(['https://popup.test/'])
  })

  for (const name of ['will-navigate', 'will-redirect'] as const) {
    it(`${name} blocks every scheme but http, https and about:blank`, () => {
      const guest = new FakeGuestContents()
      guardGuest(guest, { send: () => undefined })
      const listener = guest.listeners.get(name)!
      for (const url of ['http://a.test/', 'https://a.test/', 'about:blank']) {
        const e = event()
        listener(e, url)
        expect(e.prevented, url).toBe(false)
      }
      for (const url of ['file:///etc/hosts', 'javascript:alert(1)', 'data:text/html,hi', 'chrome://settings']) {
        const e = event()
        listener(e, url)
        expect(e.prevented, url).toBe(true)
      }
    })
  }
})

describe('routePullRequestLinks', () => {
  const PR = 'https://github.com/owner/repo/pull/1'

  function pullRequestGuest() {
    const guest = {
      openHandler: null as ((details: { url: string }) => { action: 'deny' }) | null,
      domReady: null as (() => void) | null,
      input: null as ((event: unknown, input: { type?: string }) => void) | null,
      injected: [] as Array<{ world: number; code: string }>,
      loads: [] as string[],
      url: PR,
      setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }) {
        guest.openHandler = handler
      },
      on(name: string, listener: (event: unknown, input: { type?: string }) => void) {
        if (name === 'dom-ready') guest.domReady = listener as () => void
        else guest.input = listener
      },
      executeJavaScriptInIsolatedWorld(world: number, scripts: Array<{ code: string }>) {
        guest.injected.push({ world, code: scripts[0]!.code })
        return Promise.resolve()
      },
      getURL: () => guest.url,
      loadURL(url: string) {
        guest.loads.push(url)
        return Promise.resolve()
      },
    }
    return guest
  }

  it('opens a popup that leaves the PR in the default browser, loads one inside it in place, and drops any other scheme', async () => {
    const guest = pullRequestGuest()
    const opened: string[] = []
    routePullRequestLinks(guest, (url) => opened.push(url), () => 0)
    guest.input!({}, { type: 'mouseUp' })
    for (const url of ['https://example.com/', `${PR}/files`, 'file:///etc/hosts', 'javascript:alert(1)']) {
      expect(guest.openHandler!({ url }), url).toEqual({ action: 'deny' })
    }
    await Promise.resolve()
    expect(opened).toEqual(['https://example.com/'])
    expect(guest.loads).toEqual([`${PR}/files`])
  })

  it('loads every web popup in place off a PR page, as on a sign-in step, with no gesture behind it', () => {
    const guest = pullRequestGuest()
    guest.url = 'https://ghe.example.com/sessions/two-factor/webauthn'
    const opened: string[] = []
    routePullRequestLinks(guest, (url) => opened.push(url), () => 0)
    expect(guest.openHandler!({ url: 'https://idp.example.com/sso' })).toEqual({ action: 'deny' })
    expect(guest.loads).toEqual(['https://idp.example.com/sso'])
    expect(opened).toEqual([])
  })

  it('opens outside only within a second of a click or key press, and once per gesture', () => {
    const guest = pullRequestGuest()
    const opened: string[] = []
    let clock = 10_000
    routePullRequestLinks(guest, (url) => opened.push(url), () => clock)
    guest.openHandler!({ url: 'https://no-gesture.test/' })
    guest.input!({}, { type: 'mouseMove' })
    guest.openHandler!({ url: 'https://mouse-move.test/' })
    guest.input!({}, { type: 'mouseUp' })
    clock += 1_000
    guest.openHandler!({ url: 'https://click.test/' })
    guest.openHandler!({ url: 'https://same-click.test/' })
    guest.input!({}, { type: 'keyDown' })
    clock += 1_001
    guest.openHandler!({ url: 'https://stale-key.test/' })
    guest.input!({}, { type: 'keyDown' })
    guest.openHandler!({ url: 'https://key.test/' })
    guest.input!({}, { type: 'rawKeyDown' })
    guest.openHandler!({ url: 'https://raw-key.test/' })
    expect(opened).toEqual(['https://click.test/', 'https://key.test/', 'https://raw-key.test/'])
  })

  it('installs the router outside the page’s world, at once and on every page after', () => {
    const guest = pullRequestGuest()
    routePullRequestLinks(guest, () => undefined)
    expect(guest.injected).toHaveLength(1)
    guest.domReady!()
    expect(guest.injected).toHaveLength(2)
    for (const { world, code } of guest.injected) {
      expect(world).not.toBe(0)
      expect(code).toContain('addEventListener')
    }
  })

  it('does nothing for a guest it already routes', () => {
    const guest = pullRequestGuest()
    routePullRequestLinks(guest, () => undefined)
    const handler = guest.openHandler
    routePullRequestLinks(guest, () => undefined)
    expect(guest.injected).toHaveLength(1)
    expect(guest.openHandler).toBe(handler)
  })

  describe('routeOwnGuest', () => {
    const candidate = (type: string, hostID: number | null) => ({
      ...pullRequestGuest(),
      getType: () => type,
      hostWebContents: hostID === null ? null : { id: hostID },
    })

    it('routes a webview the sender hosts', () => {
      const guest = candidate('webview', 7)
      expect(routeOwnGuest(7, guest, () => undefined)).toBe(true)
      expect(guest.injected).toHaveLength(1)
    })

    it('refuses an unknown id, a non-webview, and another window’s or no window’s guest', () => {
      expect(routeOwnGuest(7, undefined, () => undefined)).toBe(false)
      for (const guest of [candidate('window', 7), candidate('webview', 8), candidate('webview', null)]) {
        expect(routeOwnGuest(7, guest, () => undefined)).toBe(false)
        expect(guest.injected).toEqual([])
      }
    })
  })
})

describe('the ⌘L forward', () => {
  const key = (overrides: Partial<KeyInput> = {}): KeyInput => ({ type: 'keyDown', key: 'l', meta: true, control: false, alt: false, shift: false, ...overrides })

  it('sends ⌘L from the guest to the embedder instead of the page', () => {
    const sent: string[] = []
    const guest = new FakeGuestContents()
    guardGuest(guest, { send: (channel) => sent.push(channel) })
    const e = event()
    guest.inputListener!(e, key({ key: 'L' }))
    expect(e.prevented).toBe(true)
    expect(sent).toEqual(['menu:focusAddressBar'])
  })

  it('leaves every other key to the page', () => {
    const sent: string[] = []
    const guest = new FakeGuestContents()
    guardGuest(guest, { send: (channel) => sent.push(channel) })
    for (const input of [key({ meta: false }), key({ control: true }), key({ alt: true }), key({ shift: true }), key({ key: 'k' }), key({ type: 'keyUp' })]) {
      const e = event()
      guest.inputListener!(e, input)
      expect(e.prevented, JSON.stringify(input)).toBe(false)
    }
    expect(sent).toEqual([])
  })
})

describe('guardBrowserSession', () => {
  it('cancels every download and denies every permission', () => {
    let download: ((event: { preventDefault(): void }) => void) | null = null
    let request: Parameters<BrowserSession['setPermissionRequestHandler']>[0] | null = null
    let check: (() => boolean) | null = null
    const handlers = new Map<string, (request: unknown) => Response>()
    const session: BrowserSession = {
      protocol: { handle: (scheme, handler) => void handlers.set(scheme, handler) },
      on: (_name, listener) => {
        download = listener
      },
      setPermissionRequestHandler: (handler) => {
        request = handler
      },
      setPermissionCheckHandler: (handler) => {
        check = handler
      },
    }
    guardBrowserSession(session)

    const e = event()
    download!(e)
    expect(e.prevented).toBe(true)
    const answers: boolean[] = []
    for (const permission of ['media', 'geolocation', 'notifications', 'clipboard-read']) {
      request!({}, permission, (granted) => answers.push(granted))
    }
    expect(answers).toEqual([false, false, false, false])
    expect(check!()).toBe(false)
  })

  it('refuses every file: request at the protocol layer', async () => {
    const handlers = new Map<string, (request: unknown) => Response>()
    guardBrowserSession({
      on: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      protocol: { handle: (scheme, handler) => void handlers.set(scheme, handler) },
    })
    expect([...handlers.keys()]).toEqual(['file'])
    const response = handlers.get('file')!({ url: 'file:///etc/hosts' })
    expect(response.status).toBe(403)
    expect(await response.text()).toBe('')
  })
})

describe('guardEmbedder', () => {
  it('hardens every attach and guards every attached guest', () => {
    const listeners = new Map<string, (...args: never[]) => void>()
    const embedder = {
      send: () => undefined,
      on: (name: string, listener: (...args: never[]) => void) => {
        listeners.set(name, listener)
      },
    } as unknown as EmbedderContents
    guardEmbedder(embedder)
    expect(listeners.get('will-attach-webview')).toBe(hardenWebviewAttach)
    const guest = new FakeGuestContents()
    ;(listeners.get('did-attach-webview') as unknown as (event: unknown, contents: GuestContents) => void)({}, guest)
    expect(guest.openHandler).not.toBeNull()
    expect([...guest.listeners.keys()].sort()).toEqual(['will-navigate', 'will-redirect'])
    expect(guest.inputListener).not.toBeNull()
  })
})
