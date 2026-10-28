import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'
import { clickMenuItem, launchApp, workspaceRow } from './launchApp.ts'

const MARKER = 'STEWARDX-BROWSER-PAGE'
/** Pure blue, so a pixel read over the guest can tell the page from anything the embedder draws. */
const PAGE = `<!doctype html><html><body style="margin:0;background:rgb(0,0,255);height:100vh"><p style="color:rgb(0,0,255)">${MARKER}</p><script>window.keys = []; addEventListener('keydown', (event) => window.keys.push(event.key))</script></body></html>`

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

function visiblePane(window: Page): Locator {
  return window.locator('.browser-pane:not([hidden])')
}

async function go(window: Page, address: string): Promise<void> {
  const input = visiblePane(window).locator('.browser-pane__address')
  await input.fill(address)
  await input.press('Enter')
}

/** Runs `script` in the only `<webview>` guest there is — this spec opens exactly one. */
async function inGuest(app: ElectronApplication, script: string): Promise<unknown> {
  return await app.evaluate(async ({ webContents }, source) => {
    const guests = webContents.getAllWebContents().filter((contents) => contents.getType() === 'webview')
    if (guests.length !== 1) return `expected one guest, found ${guests.length}`
    return await guests[0]!.executeJavaScript(source)
  }, script)
}

/**
 * Whether a pixel is the guest page's blue. Not an equality test, because the software GPU path
 * Chromium falls back to without its sandbox shifts a channel by a few counts — pure blue reads
 * `6,0,255`. Both callers ask which layer is drawn at a point, never how faithful its colour is.
 */
function isPageBlue(pixel: number[]): boolean {
  return pixel[0]! <= 8 && pixel[1]! <= 8 && pixel[2]! >= 247
}

/** The main window's pixel at a CSS point, as `[r, g, b]`. */
async function pixelAt(app: ElectronApplication, x: number, y: number): Promise<number[]> {
  return await app.evaluate(async ({ BrowserWindow }, point) => {
    const win = BrowserWindow.getAllWindows()[0]!
    const image = await win.webContents.capturePage({ x: Math.round(point.x), y: Math.round(point.y), width: 1, height: 1 })
    const bitmap = image.toBitmap()
    return [bitmap[2]!, bitmap[1]!, bitmap[0]!]
  }, { x, y })
}

test('the Browser view loads a local page in a locked-down guest, under DOM overlays, and keeps it across a switch', async ({}, testInfo) => {
  let requests = 0
  const server = createServer((_request, response) => {
    requests += 1
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(PAGE)
  })
  const port = await listen(server)
  const closedServer = createServer()
  const closedPort = await listen(closedServer)
  await close(closedServer)

  const { app, window, close: closeApp } = await launchApp()
  try {
    await workspaceRow(window, 'frontend').click()
    await window.locator('.special-tab[data-special="browser"]').click()
    await expect(visiblePane(window)).toHaveCount(1)

    await go(window, `127.0.0.1:${port}`)
    const address = visiblePane(window).locator('.browser-pane__address')
    await expect(address).toHaveValue(`http://127.0.0.1:${port}/`)
    await expect.poll(() => inGuest(app, 'document.body.innerText'), { timeout: 20_000 }).toContain(MARKER)

    expect(await inGuest(app, 'typeof require')).toBe('undefined')
    expect(await inGuest(app, 'typeof process')).toBe('undefined')
    // The browser partition's session denies permission checks, which Electron otherwise grants.
    expect(await inGuest(app, "navigator.permissions.query({ name: 'geolocation' }).then((status) => status.state)")).toBe('denied')

    // ⌘L typed into a focused page reaches the address bar through main, and never the page.
    await visiblePane(window).locator('webview').click()
    await app.evaluate(({ webContents }) => {
      const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview')!
      guest.focus()
      guest.sendInputEvent({ type: 'keyDown', keyCode: 'l', modifiers: ['meta'] })
      guest.sendInputEvent({ type: 'char', keyCode: 'l', modifiers: ['meta'] })
      guest.sendInputEvent({ type: 'keyUp', keyCode: 'l', modifiers: ['meta'] })
    })
    await expect
      .poll(() => window.evaluate(() => document.activeElement?.classList.contains('browser-pane__address') === true))
      .toBe(true)
    expect(
      await window.evaluate(() => {
        const input = document.activeElement as HTMLInputElement
        return [input.selectionStart, input.selectionEnd, input.value.length]
      }),
    ).toEqual([0, `http://127.0.0.1:${port}/`.length, `http://127.0.0.1:${port}/`.length])
    expect(await inGuest(app, 'window.keys')).toEqual([])

    // A popup opens no window and loads in place.
    await inGuest(app, "window.open('/popup'); 'opened'")
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(`http://127.0.0.1:${port}/popup`)
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
    await go(window, `127.0.0.1:${port}`)
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(`http://127.0.0.1:${port}/`)

    // main refuses file: whatever starts the load — here the guest's own loadURL, past the renderer's normaliser.
    const localFile = testInfo.outputPath('local-file.txt')
    const localFileText = 'stewardx-local-file-sentinel'
    mkdirSync(testInfo.outputDir, { recursive: true })
    writeFileSync(localFile, localFileText)
    await app.evaluate(async ({ webContents }, url) => {
      const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview')!
      await guest.loadURL(url).catch(() => undefined)
      while (guest.isLoading()) await new Promise((resolve) => setTimeout(resolve, 50))
    }, pathToFileURL(localFile).href)
    const afterFile = String(await inGuest(app, "document.body ? document.body.innerText : ''"))
    expect(afterFile).not.toContain(localFileText)
    await go(window, `127.0.0.1:${port}`)
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(`http://127.0.0.1:${port}/`)

    // A DOM overlay over the guest: the viewport menu drops down over the page.
    const webview = visiblePane(window).locator('webview')
    const guestBox = (await webview.boundingBox())!
    await expect.poll(async () => isPageBlue(await pixelAt(app, guestBox.x + guestBox.width - 10, guestBox.y + guestBox.height - 10))).toBe(true)
    await visiblePane(window).locator('.browser-pane__menu[aria-label="Responsive viewport"]').click()
    const menu = window.locator('.file-tree-menu')
    await expect(menu).toBeVisible()
    const menuBox = (await menu.boundingBox())!
    const x = menuBox.x + menuBox.width / 2
    const y = menuBox.y + menuBox.height - 6
    expect(y).toBeGreaterThan(guestBox.y)
    expect(await window.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.closest('.file-tree-menu') !== null, [x, y])).toBe(true)
    await expect.poll(async () => isPageBlue(await pixelAt(app, x, y))).toBe(false)
    await window.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)

    await go(window, `127.0.0.1:${closedPort}`)
    await expect(visiblePane(window).locator('.browser-pane__failure-title')).toHaveText('Can’t Load Page', { timeout: 20_000 })

    await go(window, 'file:///etc/hosts')
    await expect(visiblePane(window).locator('.browser-pane__failure-title')).toHaveText('Not a Valid Address')
    await expect(visiblePane(window).locator('.browser-pane__failure-message')).toHaveText('StewardX can’t open “file:///etc/hosts”.')
    await visiblePane(window).locator('.browser-pane__dismiss').click()

    await go(window, `127.0.0.1:${port}`)
    await expect(visiblePane(window).locator('.browser-pane__failure')).toBeHidden({ timeout: 20_000 })
    await expect.poll(() => inGuest(app, 'document.body.innerText'), { timeout: 20_000 }).toContain(MARKER)
    const requestsBeforeSwitch = requests

    await workspaceRow(window, 'billing-api').click()
    await expect(visiblePane(window)).toHaveCount(0)
    await workspaceRow(window, 'frontend').click()
    await window.locator('.special-tab[data-special="browser"]').click()
    await expect(address).toHaveValue(`http://127.0.0.1:${port}/`)
    expect(await inGuest(app, 'document.body.innerText')).toContain(MARKER)
    expect(await inGuest(app, 'location.href')).toBe(`http://127.0.0.1:${port}/`)
    expect(requests).toBe(requestsBeforeSwitch)

    // And it survives the column layout changing under it. A `<webview>` loses its guest the moment
    // anything above it is re-parented, and hiding the file tree used to do exactly that — building
    // and disposing a splitter around the viewer — which left the pane blank with no way back.
    await clickMenuItem(app, ['View', 'Show File Tree'])
    await expect(window.locator('.file-tree')).toHaveCount(0)
    expect(await inGuest(app, 'document.body.innerText')).toContain(MARKER)
    await clickMenuItem(app, ['View', 'Show File Tree'])
    await expect(window.locator('.file-tree')).toHaveCount(1)
    expect(await inGuest(app, 'document.body.innerText')).toContain(MARKER)
    expect(requests).toBe(requestsBeforeSwitch)
  } finally {
    await closeApp()
    await close(server)
  }
})

const PULL_REQUEST_PAGE = `<!doctype html><html><body style="margin:0">
<a id="out" href="/owner/repo/actions/runs/1" style="display:block;height:40px">run</a>
<a id="own" href="/owner/repo/pull/1/files" style="display:block;height:40px">files</a>
</body></html>`

/** A real left click on `selector` in the only guest, so the page sees a user gesture. */
async function clickInGuest(app: ElectronApplication, selector: string): Promise<void> {
  const box = (await inGuest(app, `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return { x: r.x + 5, y: r.y + 5 } })()`)) as { x: number; y: number }
  await app.evaluate(({ webContents }, point) => {
    const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview')!
    guest.sendInputEvent({ type: 'mouseDown', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    guest.sendInputEvent({ type: 'mouseUp', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  }, box)
}

test('a guest marked as a pull request opens links that leave the PR in the default browser, and follows its own', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(PULL_REQUEST_PAGE)
  })
  const port = await listen(server)
  const { app, window, close: closeApp } = await launchApp()
  try {
    await app.evaluate(({ shell }) => {
      const opened: string[] = []
      ;(globalThis as { opened?: string[] }).opened = opened
      shell.openExternal = async (url: string) => void opened.push(url)
    })
    const opened = (): Promise<string[]> => app.evaluate(() => (globalThis as { opened?: string[] }).opened ?? [])

    await workspaceRow(window, 'frontend').click()
    await window.locator('.special-tab[data-special="browser"]').click()
    const pullRequest = `http://127.0.0.1:${port}/owner/repo/pull/1`
    await go(window, pullRequest)
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(pullRequest)

    // The Browser view routes nothing: the same click follows the link in place.
    await clickInGuest(app, '#out')
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(`http://127.0.0.1:${port}/owner/repo/actions/runs/1`)
    expect(await opened()).toEqual([])

    await go(window, pullRequest)
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(pullRequest)
    const domReadyListeners = (): Promise<number> =>
      app.evaluate(({ webContents }) => webContents.getAllWebContents().find((contents) => contents.getType() === 'webview')!.listenerCount('dom-ready'))
    const before = await domReadyListeners()
    await visiblePane(window).locator('webview').evaluate((element) => {
      const webview = element as HTMLElement & { getWebContentsId(): number }
      globalThis.window.stewardx.browser.routePullRequestLinks(webview.getWebContentsId())
    })
    // Main has routed the guest once its dom-ready listener is on, and the router is in once a later
    // script in the same world has run, since a world runs its scripts in order.
    await expect.poll(domReadyListeners).toBe(before + 1)
    await app.evaluate(async ({ webContents }) => {
      await webContents.getAllWebContents().find((contents) => contents.getType() === 'webview')!.executeJavaScriptInIsolatedWorld(1001, [{ code: '0' }])
    })

    await clickInGuest(app, '#out')
    await expect.poll(opened, { timeout: 20_000 }).toEqual([`http://127.0.0.1:${port}/owner/repo/actions/runs/1`])
    expect(await inGuest(app, 'location.href')).toBe(pullRequest)
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)

    await clickInGuest(app, '#own')
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(`${pullRequest}/files`)

    // The router survives a full page load: the next page gets its own copy.
    await clickInGuest(app, '#out')
    await expect.poll(async () => (await opened()).length, { timeout: 20_000 }).toBe(2)

    // A page's own window.open, with no click behind it, opens nothing. The click after it is the
    // positive control: its open reaches main later, so a leaked one would sit before it in the list.
    await inGuest(app, "window.open('https://example.com/'); 'opened'")
    await clickInGuest(app, '#out')
    const runs = `http://127.0.0.1:${port}/owner/repo/actions/runs/1`
    await expect.poll(opened, { timeout: 20_000 }).toEqual([runs, runs, runs])
    expect(await inGuest(app, 'location.href')).toBe(`${pullRequest}/files`)

    // Off a PR page, as on a sign-in step, the same click follows the link in place.
    // A click before the router is back would follow the link whatever the rule, so wait for it:
    // main's own dom-ready listener runs first, and the world runs its scripts in order.
    const login = `http://127.0.0.1:${port}/login`
    await app.evaluate(({ webContents }) => {
      const state = globalThis as { routed?: string }
      state.routed = 'waiting'
      const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview')!
      guest.once('dom-ready', () =>
        void guest.executeJavaScriptInIsolatedWorld(1001, [{ code: '0' }]).then(
          () => (state.routed = 'routed'),
          (error: unknown) => (state.routed = String(error)),
        ),
      )
    })
    await go(window, login)
    await expect.poll(() => app.evaluate(() => (globalThis as { routed?: string }).routed), { timeout: 20_000 }).toBe('routed')
    expect(await inGuest(app, 'location.href')).toBe(login)
    await clickInGuest(app, '#out')
    await expect.poll(() => inGuest(app, 'location.href'), { timeout: 20_000 }).toBe(runs)
    expect(await opened()).toEqual([runs, runs, runs])
  } finally {
    await closeApp()
    await close(server)
  }
})
