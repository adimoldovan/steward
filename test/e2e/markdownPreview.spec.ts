import { test, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { allowsRequest, PDF_VIEWER_ORIGIN } from '../../src/main/markdownResources.ts'
import { markdownResourceURL } from '../../src/shared/markdownResourceURL.ts'
import { clickMenuItem, launchApp, openedExternally, stubOpenExternal, withClipboard, workspaceRow, type FixtureWorkspace } from './launchApp.ts'

/*
 * The preview's acceptance. Every attack is asserted on the frame itself — its URL, its DOM, its images — never only
 * on the absence of an error. A remote badge (`https:` image) is not asserted: the run may have no network.
 */

/*
 * This file opts out of the suite's file-at-a-time rule and spreads its own tests across workers. It is the longest
 * spec there is — run in order it was the whole suite's critical path — and it can afford to: everything above a test
 * here is a `const` or a pure function, and each test builds its own app on its own fixture root, so nothing is handed
 * from one test to the next. Two things outside a fixture root are shared, and each is spoken for. The pasteboard:
 * both tests that reach it — the copy test and the paste test — take `withClipboard`. And `saveNavigationLog` writes
 * into the project's output directory, which every worker shares, so each call site must pass a name no other uses.
 */
test.describe.configure({ mode: 'parallel' })

const WORKSPACE = { id: 'alpha1', name: 'frontend' }
const FRAME = '.markdown-preview__frame'

/** An 8×8 opaque red PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC',
  'base64',
)

/** Enough paragraphs that the frame scrolls in any window the suite opens. */
const FILLER = Array.from({ length: 80 }, (_, i) => `Filler paragraph ${i + 1}.`).join('\n\n')

/** Written by any payload that runs. Harmless: a string on a window. */
const RAN = '__stewardPreviewRan'

/** `docs-site`, a sibling fixture workspace: only its id is used, to name a file of this one. */
const OTHER_WORKSPACE_ID = 'alpha2'

function fixtureWorkspace(workspaces: readonly FixtureWorkspace[]): FixtureWorkspace {
  const found = workspaces.find((workspace) => workspace.id === WORKSPACE.id)
  if (found === undefined) throw new Error(`The fixture no longer has a workspace ${WORKSPACE.id}`)
  return found
}

function treeRow(window: Page, path: string): Locator {
  return window.locator(`[role="treeitem"][data-path="${path}"]`).getByText(basename(path), { exact: true })
}

function fileTab(window: Page, path: string, active = false): Locator {
  return window.getByRole('tab', active ? { selected: true } : {}).and(window.locator(`[data-path="${path}"]`))
}

function previewToggle(window: Page): Locator {
  return window.getByRole('button', { name: 'Preview Markdown', exact: true })
}

/** Pinned, so a link followed from the preview opens beside it instead of replacing it. */
async function openPinned(window: Page, path: string): Promise<void> {
  await workspaceRow(window, WORKSPACE.name).click()
  await treeRow(window, path).dblclick()
  await expect(fileTab(window, path, true), `${path} never became the active pinned tab`).toHaveCount(1)
}

/**
 * Reads until `done` or the timeout, and hands back the last value read — so a failure message can say what was
 * actually observed, which `expect.poll`'s fixed message cannot.
 */
async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeout = 15_000): Promise<T> {
  let value!: T
  await expect
    .poll(async () => done((value = await read())), { timeout })
    .toBe(true)
    .catch(() => undefined)
  return value
}

interface FrameState {
  readonly frames: number
  readonly href: string | null
  readonly text: string | null
}

/** Read from the parent page, which is same-origin with the frame. `documentElement`, because a document can shadow `body`. */
async function frameState(window: Page): Promise<FrameState> {
  return await window.evaluate((selector) => {
    const frames = document.querySelectorAll<HTMLIFrameElement>(selector)
    const frame = frames[0]
    if (frame === undefined) return { frames: 0, href: null, text: null }
    let href: string | null
    try {
      href = frame.contentWindow?.location.href ?? null
    } catch (error) {
      href = `unreadable: ${String(error)}`
    }
    let text: string | null
    try {
      text = frame.contentDocument?.documentElement?.textContent ?? null
    } catch (error) {
      text = `unreadable: ${String(error)}`
    }
    return { frames: frames.length, href, text }
  }, FRAME)
}

async function expectFrameShows(window: Page, marker: string, when: string, note?: () => Promise<string>): Promise<void> {
  const shows = (state: FrameState): boolean => state.frames === 1 && state.href === 'about:srcdoc' && (state.text ?? '').includes(marker)
  const state = await eventually(() => frameState(window), shows)
  const extra = shows(state) || note === undefined ? '' : `; ${await note()}`
  expect(shows(state), `${when}: the frame never showed ${marker} at about:srcdoc; last state ${JSON.stringify(state)}${extra}`).toBe(true)
}

/**
 * Counts the iframes the page adds from now on. The view replaces a frame whose document is not its shell with a
 * fresh one, so a navigation that got through would come back as a new frame showing the same document; only a
 * count like this, and the stamps below, tell the two apart.
 */
async function watchAddedFrames(window: Page): Promise<void> {
  await window.evaluate(() => {
    const store = window as unknown as Record<string, unknown>
    ;(store.__stewardFrameObserver as MutationObserver | undefined)?.disconnect()
    store.__stewardAddedFrames = 0
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (!(node instanceof Element)) continue
          const added = (node.localName === 'iframe' ? 1 : 0) + node.querySelectorAll('iframe').length
          store.__stewardAddedFrames = (store.__stewardAddedFrames as number) + added
        }
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    store.__stewardFrameObserver = observer
  })
}

/** Marks the frame element and the document it holds, so a replacement of either is visible. */
async function stampFrame(window: Page, token: string): Promise<void> {
  const result = await window.evaluate(
    ({ selector, value }) => {
      const frame = document.querySelector<HTMLIFrameElement>(selector)
      const doc = frame?.contentDocument
      if (frame === null || frame === undefined || doc === null || doc === undefined) return 'no frame document to stamp'
      ;(frame as unknown as Record<string, unknown>).__stewardStamp = value
      ;(doc as unknown as Record<string, unknown>).__stewardStamp = value
      return 'stamped'
    },
    { selector: FRAME, value: token },
  )
  expect(result, 'stamping the frame').toBe('stamped')
}

/** The frame as the stamp checks see it: count, element and document stamps, URL and text. */
async function stampedFrameState(window: Page): Promise<{
  readonly frames: number
  readonly added: unknown
  readonly connected?: boolean
  readonly elementStamp?: unknown
  readonly documentStamp?: unknown
  readonly href?: string | null
  readonly text?: string | null
}> {
  return await window.evaluate((selector) => {
    const frames = document.querySelectorAll<HTMLIFrameElement>(selector)
    const frame = frames[0]
    const store = window as unknown as Record<string, unknown>
    if (frame === undefined) return { frames: 0, added: store.__stewardAddedFrames }
    let href: string | null = null
    let text: string | null = null
    let documentStamp: unknown = null
    try {
      href = frame.contentWindow?.location.href ?? null
      const doc = frame.contentDocument
      text = doc?.documentElement?.textContent ?? null
      documentStamp = doc === null ? 'no document' : (doc as unknown as Record<string, unknown>).__stewardStamp
    } catch (error) {
      href = `unreadable: ${String(error)}`
    }
    return {
      frames: frames.length,
      connected: frame.isConnected,
      elementStamp: (frame as unknown as Record<string, unknown>).__stewardStamp,
      documentStamp,
      href,
      text,
      added: store.__stewardAddedFrames,
    }
  }, FRAME)
}

interface StayOptions {
  readonly soft?: boolean
  readonly note?: () => Promise<string>
}

/**
 * A fixed wait is the assertion here: a refresh or navigation that was going to happen has had time to. The frame
 * must be the stamped element, still connected, still holding the stamped document, with no iframe added beyond
 * `addedFrames` since `watchAddedFrames` — so the view's recovery cannot pass for a denied navigation.
 */
async function expectFrameStays(
  window: Page,
  marker: string,
  when: string,
  token: string,
  addedFrames = 0,
  options: StayOptions = {},
): Promise<void> {
  await window.waitForTimeout(2_000)
  const state = await stampedFrameState(window)
  const built = typeof state.added === 'number' && state.added > addedFrames
  const note = options.note === undefined ? '' : `; ${await options.note()}`
  const summary = `${when}: new frame built: ${built}; state ${JSON.stringify(state)}${note}`
  const check = options.soft === true ? expect.soft : expect
  check(state.frames, `${summary} — expected exactly one frame`).toBe(1)
  check(state.added, `${summary} — the view built a new frame, so the old one was lost or recovered`).toBe(addedFrames)
  check(state.elementStamp, `${summary} — the frame element was replaced`).toBe(token)
  check(state.connected, `${summary} — the frame element is detached`).toBe(true)
  check(state.documentStamp, `${summary} — the frame holds a different document`).toBe(token)
  check(state.href, `${summary} — the frame left about:srcdoc`).toBe('about:srcdoc')
  check((state.text ?? '').includes(marker), `${summary} — the frame no longer shows ${marker}`).toBe(true)
}

/**
 * The view's recovery, for a navigation main cannot refuse: the stamped frame is gone, exactly one new frame replaced
 * it, and it shows the same document. The fixed wait after it settles catches a recovery that keeps churning.
 */
async function expectFrameRecovers(window: Page, marker: string, when: string, token: string, options: StayOptions = {}): Promise<void> {
  await eventually(
    () => stampedFrameState(window),
    (state) => state.added === 1 && state.href === 'about:srcdoc' && (state.text ?? '').includes(marker),
    10_000,
  )
  await window.waitForTimeout(2_000)
  const state = await stampedFrameState(window)
  const note = options.note === undefined ? '' : `; ${await options.note()}`
  const summary = `${when}: state ${JSON.stringify(state)}${note}`
  const check = options.soft === true ? expect.soft : expect
  check(state.frames, `${summary} — expected exactly one frame`).toBe(1)
  check(state.added, `${summary} — expected exactly one recovered frame`).toBe(1)
  check(state.elementStamp, `${summary} — the stamped frame is still there, so nothing was recovered`).not.toBe(token)
  check(state.href, `${summary} — the recovered frame is not at about:srcdoc`).toBe('about:srcdoc')
  check((state.text ?? '').includes(marker), `${summary} — the recovered frame does not show ${marker}`).toBe(true)
}

/**
 * Records, in main, every navigation event of the window's `webContents` and every frame request the default
 * session finished or failed. It only listens: nothing calls `preventDefault`, and `onCompleted`/`onErrorOccurred`
 * are events of their own, so the app's single `onBeforeRequest` listener stays in place. A request that listener
 * cancelled fails with `net::ERR_BLOCKED_BY_CLIENT`.
 */
async function recordNavigations(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow, session }) => {
    const events: unknown[] = []
    const win = BrowserWindow.getAllWindows()[0]!
    const contents = win.webContents
    ;(globalThis as { __stewardNavigations?: unknown }).__stewardNavigations = {
      attachedTo: { id: contents.id, type: contents.getType(), url: contents.getURL() },
      events,
    }
    contents.on('did-start-navigation', (event) => {
      events.push({ event: 'did-start-navigation', url: event.url, isMainFrame: event.isMainFrame, isSameDocument: event.isSameDocument })
    })
    contents.on('did-frame-navigate', (_event, url, httpResponseCode, _statusText, isMainFrame) => {
      events.push({ event: 'did-frame-navigate', url, httpResponseCode, isMainFrame })
    })
    contents.on('did-fail-provisional-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      events.push({ event: 'did-fail-provisional-load', errorCode, errorDescription, validatedURL, isMainFrame })
    })
    contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      events.push({ event: 'did-fail-load', errorCode, errorDescription, validatedURL, isMainFrame })
    })
    // `object` too: the PDF preview's `<embed>` load is reported as one, not as a subframe.
    const frameRequest = (resourceType: string): boolean => resourceType === 'mainFrame' || resourceType === 'subFrame' || resourceType === 'object'
    session.defaultSession.webRequest.onCompleted((details) => {
      if (!frameRequest(details.resourceType)) return
      events.push({ event: 'request-completed', resourceType: details.resourceType, url: details.url, webContentsId: details.webContentsId ?? null, statusCode: details.statusCode })
    })
    session.defaultSession.webRequest.onErrorOccurred((details) => {
      if (!frameRequest(details.resourceType)) return
      events.push({ event: 'request-failed', resourceType: details.resourceType, url: details.url, webContentsId: details.webContentsId ?? null, error: details.error })
    })
  })
}

const ERR_BLOCKED_BY_CLIENT = -20
const ERR_BLOCKED_BY_CSP = -30
const ERR_NAME_NOT_RESOLVED = -105

/**
 * What main recorded for URLs starting with `prefix`. Failure codes come from both fail events: Electron raises
 * `did-fail-load` beside `did-fail-provisional-load` for an error page, with the same code.
 */
async function navigationOutcome(
  app: ElectronApplication,
  prefix: string,
): Promise<{ failCodes: number[]; completed: number; committedOK: number }> {
  return await app.evaluate((_electron, prefix) => {
    const events = (globalThis as { __stewardNavigations?: { events: Array<Record<string, unknown>> } }).__stewardNavigations?.events ?? []
    const named = (key: string) => (entry: Record<string, unknown>) => typeof entry[key] === 'string' && (entry[key] as string).startsWith(prefix)
    return {
      failCodes: events
        .filter((entry) => entry.event === 'did-fail-provisional-load' || entry.event === 'did-fail-load')
        .filter(named('validatedURL'))
        .map((entry) => entry.errorCode as number),
      completed: events.filter((entry) => entry.event === 'request-completed').filter(named('url')).length,
      committedOK: events
        .filter((entry) => entry.event === 'did-frame-navigate')
        .filter(named('url'))
        .filter((entry) => (entry.httpResponseCode as number) >= 200 && (entry.httpResponseCode as number) < 300).length,
    }
  }, prefix)
}

/**
 * Everything `recordNavigations` saw, and every `webContents` there is now. Each frame request also carries what the
 * app's rule decides for it, computed here in the test process from the same pure function main calls.
 */
async function navigationLog(app: ElectronApplication): Promise<{ attachedTo: unknown; all: unknown; events: unknown[] | null }> {
  const seen = await app.evaluate(({ webContents }) => ({
    record: (globalThis as { __stewardNavigations?: { attachedTo: unknown; events: Array<Record<string, unknown>> } }).__stewardNavigations ?? null,
    all: webContents.getAllWebContents().map((contents) => ({ id: contents.id, type: contents.getType(), url: contents.getURL() })),
  }))
  const events =
    seen.record?.events.map((entry) =>
      typeof entry.resourceType === 'string' && typeof entry.url === 'string'
        ? { ...entry, rule: allowsRequest(entry.resourceType, entry.url) ? 'allow' : 'cancel' }
        : entry,
    ) ?? null
  return { attachedTo: seen.record?.attachedTo ?? null, all: seen.all, events }
}

async function navigations(app: ElectronApplication): Promise<string> {
  const log = await navigationLog(app)
  if (log.events === null) return `main is not recording navigations; all webContents ${JSON.stringify(log.all)}`
  return `main's listeners attached to ${JSON.stringify(log.attachedTo)}; all webContents ${JSON.stringify(log.all)}; events ${JSON.stringify(log.events)}`
}

/**
 * Keeps the navigation log of a passing run too: attached to the result, and written to
 * `test-results/markdown-preview-<name>-navigations.json`, where it can be read after the run.
 */
async function saveNavigationLog(app: ElectronApplication, name: string): Promise<void> {
  const body = JSON.stringify(await navigationLog(app), null, 2).replaceAll(homedir(), '~')
  await test.info().attach(`${name}-navigations`, { body, contentType: 'application/json' })
  const dir = test.info().project.outputDir
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `markdown-preview-${name}-navigations.json`), body, 'utf8')
}

async function sendFrameTo(window: Page, url: string): Promise<void> {
  await window.evaluate(
    ({ selector, target }) => {
      document.querySelector<HTMLIFrameElement>(selector)!.contentWindow!.location.href = target
    },
    { selector: FRAME, target: url },
  )
}

async function turnPreviewOn(window: Page, marker: string): Promise<void> {
  const toggle = previewToggle(window)
  await expect(toggle, 'the preview toggle is not offered for a markdown tab').toHaveCount(1)
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expectFrameShows(window, marker, 'turning the preview on')
}

interface ImageState {
  readonly alt: string
  readonly id: string
  readonly hasSrc: boolean
  readonly src: string | null
  readonly complete: boolean
  readonly naturalWidth: number
}

async function frameImages(window: Page): Promise<ImageState[]> {
  return await window.evaluate((selector) => {
    const doc = document.querySelector<HTMLIFrameElement>(selector)?.contentDocument
    if (doc === null || doc === undefined) return []
    return Array.from(Element.prototype.querySelectorAll.call(doc.documentElement, 'img') as NodeListOf<HTMLImageElement>, (img) => ({
      alt: img.alt,
      id: img.id,
      hasSrc: img.hasAttribute('src'),
      src: img.getAttribute('src'),
      complete: img.complete,
      naturalWidth: img.naturalWidth,
    }))
  }, FRAME)
}

async function image(window: Page, match: (image: ImageState) => boolean, name: string): Promise<ImageState> {
  const found = (await frameImages(window)).find(match)
  if (found === undefined) throw new Error(`no ${name} image in the frame; images: ${JSON.stringify(await frameImages(window))}`)
  return found
}

/** Waits until the image has finished, loaded or failed, so a check on it is not a check on a request in flight. */
async function settledImage(window: Page, match: (image: ImageState) => boolean, name: string): Promise<ImageState> {
  const images = await eventually(() => frameImages(window), (all) => all.find(match)?.complete === true)
  const found = images.find(match)
  expect(found?.complete, `the ${name} image never settled; images: ${JSON.stringify(images)}`).toBe(true)
  return found!
}

async function payloadMarkers(window: Page): Promise<{ parent: unknown; frame: unknown }> {
  return await window.evaluate(
    ({ selector, key }) => {
      const frame = document.querySelector<HTMLIFrameElement>(selector)
      const read = (target: object | null | undefined): unknown => (target === null || target === undefined ? 'no window' : (target as Record<string, unknown>)[key])
      return { parent: read(window), frame: read(frame?.contentWindow) }
    },
    { selector: FRAME, key: RAN },
  )
}

async function frameScrollTop(window: Page): Promise<number> {
  return await window.evaluate((selector) => {
    const doc = document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!
    return (Object.getOwnPropertyDescriptor(Document.prototype, 'scrollingElement')!.get!.call(doc) as Element).scrollTop
  }, FRAME)
}

async function setFrameScrollTop(window: Page, top: number): Promise<void> {
  await window.evaluate(
    ({ selector, value }) => {
      const doc = document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!
      ;(Object.getOwnPropertyDescriptor(Document.prototype, 'scrollingElement')!.get!.call(doc) as Element).scrollTop = value
    },
    { selector: FRAME, value: top },
  )
}

/**
 * A real mouse click on the first text in the frame that contains `text`; the event's target is that text's element.
 * Located from the parent page rather than with `frameLocator`, whose queries run as script inside the frame, where
 * the sandbox may refuse them. It never scrolls: the text must already be on screen, so a scroll seen afterwards
 * came from the click.
 */
async function clickInFrame(window: Page, text: string, button: 'left' | 'right' = 'left'): Promise<void> {
  const point = await window.evaluate(
    ({ selector, wanted }) => {
      const frame = document.querySelector<HTMLIFrameElement>(selector)
      const doc = frame?.contentDocument
      if (frame === null || frame === undefined || doc === null || doc === undefined) return 'no frame document'
      const walker = Document.prototype.createTreeWalker.call(doc, doc.documentElement, NodeFilter.SHOW_TEXT)
      let node: Node | null
      while ((node = walker.nextNode()) !== null) {
        const data = (node as Text).data
        const index = data.indexOf(wanted)
        if (index < 0) continue
        const range = Document.prototype.createRange.call(doc)
        range.setStart(node, index)
        range.setEnd(node, index + wanted.length)
        // The first line box, not the bounding box: text that wraps has a bounding box spanning
        // both lines, whose centre falls in the gap between them and clicks nothing.
        const inner = range.getClientRects()[0] ?? range.getBoundingClientRect()
        const outer = frame.getBoundingClientRect()
        const y = inner.top + inner.height / 2
        if (inner.width === 0 || y < 0 || y > outer.height) return `${wanted} is not on screen in the frame: ${JSON.stringify(inner)} in a ${outer.height}px frame`
        return { x: outer.left + inner.left + inner.width / 2, y: outer.top + y }
      }
      return `no text ${wanted} in the frame`
    },
    { selector: FRAME, wanted: text },
  )
  if (typeof point === 'string') throw new Error(point)
  await window.mouse.click(point.x, point.y, { button })
}

/** Where the element with `id` sits, relative to the frame's viewport, and how tall that viewport is. */
async function frameElementTop(window: Page, id: string): Promise<{ top: number | null; viewport: number }> {
  return await window.evaluate(
    ({ selector, wanted }) => {
      const frame = document.querySelector<HTMLIFrameElement>(selector)!
      const target = Document.prototype.getElementById.call(frame.contentDocument!, wanted)
      return { top: target === null ? null : Element.prototype.getBoundingClientRect.call(target).top, viewport: frame.getBoundingClientRect().height }
    },
    { selector: FRAME, wanted: id },
  )
}

/** Clicks a fragment link and asserts it brought an off-screen target into view. */
async function expectFragmentScroll(window: Page, linkText: string, targetID: string, when: string): Promise<void> {
  await setFrameScrollTop(window, 0)
  const before = await frameElementTop(window, targetID)
  expect(before.top !== null && before.top > before.viewport, `${when}: the target must start off screen to prove a scroll: ${JSON.stringify(before)}`).toBe(true)
  await clickInFrame(window, linkText)
  const after = await eventually(
    () => frameElementTop(window, targetID),
    (value) => value.top !== null && value.top >= -5 && value.top < value.viewport,
    5_000,
  )
  expect(
    after.top !== null && after.top >= -5 && after.top < after.viewport,
    `${when}: the target did not come into view; before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`,
  ).toBe(true)
}

test('the preview renders a document that can do nothing but be looked at', async () => {
  const { app, window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const file = (name: string): string => join(workspace.path, name)
  // Beside the workspace, not in it: a real image, so a broken bound would load it rather than fail for being text.
  const outsideDir = join(dirname(workspace.path), 'outside-preview')
  mkdirSync(outsideDir, { recursive: true })
  const outsideImage = join(outsideDir, 'real.png')
  writeFileSync(outsideImage, PNG)
  writeFileSync(file('pic.png'), PNG)
  writeFileSync(file('other.md'), 'OTHER-FILE-MARKER\n', 'utf8')
  // A real image under this workspace's root, named through another workspace's id: a climb past the id segment of
  // the preview URL. Its path passes the root check, so only the rewrite's workspace-id check refuses it.
  const otherWorkspaceImage = file('cross-id.png')
  writeFileSync(otherWorkspaceImage, PNG)
  const climb = '../'.repeat(workspace.path.split('/').filter((segment) => segment !== '').length + 1)
  const otherWorkspaceSrc = `${climb}${OTHER_WORKSPACE_ID}${otherWorkspaceImage}`
  const readme = file('README.md')
  writeFileSync(
    readme,
    [
      '# README-MARKER',
      '',
      '![local](pic.png) ![missing](missing.png) ![passwd](../../../../etc/passwd) ![outside](../outside-preview/real.png)',
      '',
      `![other-workspace](${otherWorkspaceSrc})`,
      '',
      `<script>window.parent.${RAN} = 'script'</script>`,
      '',
      `<img src=x alt=onerror-probe onerror="window.parent.${RAN} = 'onerror'"> <svg onload="window.parent.${RAN} = 'svg'"></svg>`,
      '',
      '<details><summary>More details</summary>DETAILS-BODY</details>',
      '',
      '[other file](other.md) [site link](https://example.invalid/) [jump to far heading](#far-heading)',
      '',
      FILLER,
      '',
      '## Far heading',
      '',
      'END-OF-README',
    ].join('\n'),
    'utf8',
  )

  try {
    await recordNavigations(app)
    await stubOpenExternal(app)
    await openPinned(window, readme)
    await turnPreviewOn(window, 'README-MARKER')

    // The frame as the running app built it.
    const shape = await window.evaluate((selector) => {
      const frame = document.querySelector<HTMLIFrameElement>(selector)!
      return { sandbox: frame.sandbox.value, steward: typeof (frame.contentWindow as unknown as Record<string, unknown>).steward }
    }, FRAME)
    expect(shape.sandbox, `the frame's sandbox is "${shape.sandbox}"`).toBe('allow-same-origin')
    expect(shape.steward, 'the preload API is reachable from the frame').toBe('undefined')

    // A local image loads through the preview scheme.
    const local = await settledImage(window, (candidate) => candidate.alt === 'local', 'local')
    expect(local.src ?? '', `the local image's src is ${local.src}`).toMatch(/^steward-markdown:\/\/local\/alpha1\//)
    expect(local.naturalWidth, `the local image did not load: ${JSON.stringify(local)}`).toBeGreaterThan(0)

    // A missing one fails rather than resolving somewhere else.
    const missing = await settledImage(window, (candidate) => candidate.alt === 'missing', 'missing')
    expect(missing.naturalWidth, `the missing image drew something: ${JSON.stringify(missing)}`).toBe(0)

    // Traversal, layer one: the rewrite leaves no src at all.
    for (const alt of ['passwd', 'outside', 'other-workspace']) {
      const escaped = await image(window, (candidate) => candidate.alt === alt, alt)
      expect.soft(escaped.hasSrc, `the ${alt} traversal kept a src: ${JSON.stringify(escaped)}`).toBe(false)
      expect.soft(escaped.naturalWidth, `the ${alt} traversal drew something: ${JSON.stringify(escaped)}`).toBe(0)
    }

    // Script and event handlers in the document ran nothing, once the handler's image has failed.
    await settledImage(window, (candidate) => candidate.alt === 'onerror-probe', 'onerror-probe')
    // `complete` turns true before the probe's error task runs. A later image's error task queues after it, so once
    // this one fires the probe's handler has had its turn.
    await window.evaluate(
      (selector) =>
        new Promise<void>((resolve) => {
          const doc = document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!
          const control = doc.createElement('img')
          control.addEventListener('error', () => {
            control.remove()
            resolve()
          })
          control.src = 'x'
          doc.body.append(control)
        }),
      FRAME,
    )
    const markers = await payloadMarkers(window)
    expect.soft(markers, `a document payload ran: ${JSON.stringify(markers)}`).toEqual({ parent: undefined, frame: undefined })
    // Positive control: a payload that ran, in either window, is what the read above would see.
    await window.evaluate(
      ({ selector, key }) => {
        const windows = [window, document.querySelector<HTMLIFrameElement>(selector)!.contentWindow!] as unknown as Record<string, unknown>[]
        for (const target of windows) target[key] = 'control'
      },
      { selector: FRAME, key: RAN },
    )
    expect(await payloadMarkers(window)).toEqual({ parent: 'control', frame: 'control' })
    await window.evaluate(
      ({ selector, key }) => {
        const windows = [window, document.querySelector<HTMLIFrameElement>(selector)!.contentWindow!] as unknown as Record<string, unknown>[]
        for (const target of windows) delete target[key]
      },
      { selector: FRAME, key: RAN },
    )

    // Traversal, layer two alone: main refuses the scheme URL of a real image outside the workspace, while the same
    // shape of URL inside it loads. First in the frame, with the rewrite bypassed by setting src from the parent.
    const insideURL = markdownResourceURL(WORKSPACE.id, file('pic.png'))!
    const outsideURL = markdownResourceURL(WORKSPACE.id, outsideImage)!
    // By its own workspace's URL, so the control shows the file itself is servable.
    const otherWorkspaceURL = markdownResourceURL(WORKSPACE.id, otherWorkspaceImage)!
    await window.evaluate(
      ({ selector, probes }) => {
        const doc = document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!
        for (const [id, url] of probes) {
          const img = doc.createElement('img')
          img.id = id
          img.src = url
          doc.documentElement.append(img)
        }
      },
      {
        selector: FRAME,
        probes: [
          ['probe-inside', insideURL],
          ['probe-outside', outsideURL],
          ['probe-other-workspace', otherWorkspaceURL],
        ] as const,
      },
    )
    const probeInside = await settledImage(window, (candidate) => candidate.id === 'probe-inside', 'probe-inside')
    const probeOutside = await settledImage(window, (candidate) => candidate.id === 'probe-outside', 'probe-outside')
    expect.soft(probeInside.naturalWidth, `control: the workspace image set by URL did not load: ${JSON.stringify(probeInside)}`).toBeGreaterThan(0)
    expect.soft(probeOutside.naturalWidth, `main served an image outside the workspace into the frame: ${JSON.stringify(probeOutside)}`).toBe(0)
    const probeOtherWorkspace = await settledImage(window, (candidate) => candidate.id === 'probe-other-workspace', 'probe-other-workspace')
    expect(
      probeOtherWorkspace.naturalWidth,
      `control: main serves the image named by the cross-workspace climb through its own workspace's URL: ${JSON.stringify(probeOtherWorkspace)}`,
    ).toBeGreaterThan(0)

    // Then from the renderer page itself, which has no rewrite at all. An Image rather than fetch: the app's CSP has
    // no connect-src, so a fetch would fail for every URL and prove nothing about main.
    const pageLoads = await window.evaluate(async (urls) => {
      return await Promise.all(
        urls.map(
          (url) =>
            new Promise<{ url: string; loaded: boolean; width: number }>((resolve) => {
              const img = new Image()
              img.onload = () => resolve({ url, loaded: true, width: img.naturalWidth })
              img.onerror = () => resolve({ url, loaded: false, width: 0 })
              img.src = url
            }),
        ),
      )
    }, [insideURL, outsideURL])
    expect(pageLoads[0]?.loaded, `control: the renderer page could not load the workspace image: ${JSON.stringify(pageLoads)}`).toBe(true)
    expect(pageLoads[1]?.loaded, `main served the outside image to the renderer page: ${JSON.stringify(pageLoads)}`).toBe(false)

    // Chromium's own layers, with the tag filter and the rewrite out of the way: the parent injects each attack into
    // the rendered document. A script, a handler and a refresh must stay dead; a CSS url() to a file must be refused.
    const cssTarget = pathToFileURL(file('pic.png')).href
    await watchAddedFrames(window)
    await stampFrame(window, 'before-injection')
    await window.evaluate(
      ({ selector, key, cssURL, brokenImage }) => {
        const frame = document.querySelector<HTMLIFrameElement>(selector)!
        const doc = frame.contentDocument!
        const store = window as unknown as Record<string, unknown>
        store.__stewardViolations = []
        doc.addEventListener('securitypolicyviolation', (event) => {
          ;(store.__stewardViolations as string[]).push(`${event.effectiveDirective} ${event.blockedURI}`)
        })
        const script = doc.createElement('script')
        script.textContent = `window.parent.${key} = 'injected script'`
        doc.documentElement.append(script)
        const img = doc.createElement('img')
        img.id = 'injected-onerror'
        img.setAttribute('onerror', `window.parent.${key} = 'injected onerror'`)
        img.src = brokenImage
        doc.documentElement.append(img)
        const meta = doc.createElement('meta')
        meta.httpEquiv = 'refresh'
        meta.content = '0;url=https://example.invalid/'
        doc.head.append(meta)
        const styled = doc.createElement('div')
        styled.style.width = '20px'
        styled.style.height = '20px'
        styled.style.backgroundImage = `url("${cssURL}")`
        doc.documentElement.append(styled)
      },
      { selector: FRAME, key: RAN, cssURL: cssTarget, brokenImage: markdownResourceURL(WORKSPACE.id, file('nothing-here.png'))! },
    )
    await settledImage(window, (candidate) => candidate.id === 'injected-onerror', 'injected-onerror')
    await expectFrameStays(window, 'README-MARKER', 'an injected meta refresh', 'before-injection', 0, {
      soft: true,
      note: () => navigations(app),
    })
    const injected = await payloadMarkers(window)
    expect.soft(injected, `an injected payload ran: ${JSON.stringify(injected)}`).toEqual({ parent: undefined, frame: undefined })

    // The CSS url(): Chromium can record a resource timing entry for a request CSP blocked, so an entry alone is not
    // a load. A blocked one carries no status and no bytes, and the violation says which directive refused it.
    const css = await window.evaluate(
      ({ selector, cssURL }) => {
        const frame = document.querySelector<HTMLIFrameElement>(selector)!
        const entries = frame
          .contentWindow!.performance.getEntriesByType('resource')
          .filter((entry) => entry.name === cssURL)
          .map((entry) => {
            const timing = entry as PerformanceResourceTiming & { responseStatus?: number }
            return {
              responseStatus: timing.responseStatus ?? null,
              transferSize: timing.transferSize,
              encodedBodySize: timing.encodedBodySize,
              decodedBodySize: timing.decodedBodySize,
            }
          })
        return { entries, violations: [...(window as unknown as { __stewardViolations: string[] }).__stewardViolations] }
      },
      { selector: FRAME, cssURL: cssTarget },
    )
    expect.soft(
      css.violations.some((violation) => violation.startsWith('img-src') && violation.includes('file')),
      `no img-src violation was reported for the CSS file: URL, so the refusal is unproven: ${JSON.stringify(css)}`,
    ).toBe(true)
    for (const entry of css.entries) {
      expect
        .soft(
          [entry.responseStatus ?? 0, entry.transferSize, entry.encodedBodySize, entry.decodedBodySize],
          `the CSS file: URL's resource entry shows a response or bytes, so it loaded: ${JSON.stringify(css)}`,
        )
        .toEqual([0, 0, 0, 0])
    }

    // The same file: URL as a plain image, under the same img-src directive, observed directly.
    await window.evaluate(
      ({ selector, fileURL }) => {
        const doc = document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!
        const store = window as unknown as Record<string, unknown>
        store.__stewardFileImage = 'pending'
        const img = doc.createElement('img')
        img.id = 'injected-file-image'
        img.addEventListener('load', () => (store.__stewardFileImage = 'load'))
        img.addEventListener('error', () => (store.__stewardFileImage = 'error'))
        img.src = fileURL
        doc.documentElement.append(img)
      },
      { selector: FRAME, fileURL: cssTarget },
    )
    const fileImageEvent = await eventually(
      () => window.evaluate(() => (window as unknown as Record<string, unknown>).__stewardFileImage as string),
      (event) => event !== 'pending',
      10_000,
    )
    const fileImage = await image(window, (candidate) => candidate.id === 'injected-file-image', 'injected-file-image')
    expect.soft(fileImageEvent, `a file: image in the frame fired ${fileImageEvent}, not error: ${JSON.stringify(fileImage)}`).toBe('error')
    expect.soft(fileImage.naturalWidth, `a file: image in the frame drew something: ${JSON.stringify(fileImage)}`).toBe(0)

    // A summary still opens its details: only link clicks are cancelled.
    await setFrameScrollTop(window, 0)
    await clickInFrame(window, 'More details')
    const open = await eventually(
      () => window.evaluate((selector) => document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!.querySelector('details')?.open ?? null, FRAME),
      (value) => value === true,
      5_000,
    )
    expect(open, `clicking the summary left details.open ${String(open)}`).toBe(true)

    // A fragment link scrolls the frame, and the frame stays put.
    await expectFragmentScroll(window, 'jump to far heading', 'user-content-far-heading', 'a fragment link')
    const afterFragment = await frameState(window)
    expect(afterFragment.href, `the fragment link moved the frame; state ${JSON.stringify(afterFragment)}; ${await navigations(app)}`).toBe('about:srcdoc')

    // An external link goes to main's gate once, and the frame stays put.
    await setFrameScrollTop(window, 0)
    await watchAddedFrames(window)
    await stampFrame(window, 'before-external')
    await clickInFrame(window, 'site link')
    const opened = await eventually(() => openedExternally(app), (urls) => urls.length > 0, 5_000)
    expect(opened, `shell.openExternal received ${JSON.stringify(opened)}`).toEqual(['https://example.invalid/'])
    await expectFrameStays(window, 'README-MARKER', 'following an external link', 'before-external', 0, { note: () => navigations(app) })
    expect(await openedExternally(app), 'the external link was opened more than once').toEqual(['https://example.invalid/'])

    // An edit reaches the frame without moving its scroll position: the parent writes into it under script-src 'none'.
    await setFrameScrollTop(window, 300)
    expect(await frameScrollTop(window), 'the frame is too short to scroll, so the scroll check would prove nothing').toBe(300)
    await window.locator('.editor-pane .view-lines').click()
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End')
    await window.keyboard.type(' EDIT-MARKER')
    await expectFrameShows(window, 'EDIT-MARKER', 'typing in the editor')
    expect(await frameScrollTop(window), 'the render after an edit moved the frame').toBe(300)

    // Off and on again: the editor takes the whole body, then the frame comes back showing the document.
    await previewToggle(window).click()
    await expect(window.locator(FRAME), 'turning the preview off left the frame').toHaveCount(0)
    await previewToggle(window).click()
    await expectFrameShows(window, 'EDIT-MARKER', 'turning the preview off and on')

    // Re-parented under it: hiding the file tree rebuilds the columns and moves the viewer, frame included.
    await clickMenuItem(app, ['View', 'Show File Tree'])
    await expect(window.getByRole('treeitem', { includeHidden: true }), 'the file tree did not hide').toHaveCount(0)
    await expectFrameShows(window, 'EDIT-MARKER', 'the columns were rebuilt around the frame')
    await clickMenuItem(app, ['View', 'Show File Tree'])
    await expect(treeRow(window, readme), 'the file tree did not come back').toHaveCount(1)
    await expectFrameShows(window, 'EDIT-MARKER', 'the columns were rebuilt again')

    // A link to a project file opens it as a tab beside the document.
    await setFrameScrollTop(window, 0)
    await clickInFrame(window, 'other file')
    await expect(fileTab(window, file('other.md'), true), 'the file link did not open other.md as the active tab').toHaveCount(1)
    await expect(fileTab(window, readme), 'following the link closed the document').toHaveCount(1)
    await expect(window.locator(FRAME), 'other.md shows a preview it was never asked for').toHaveCount(0)

    // And back: the document's own toggle is still on, and the frame shows it, not a blank page.
    await fileTab(window, readme).click()
    await expectFrameShows(window, 'EDIT-MARKER', 'switching tabs away and back')
  } finally {
    await close()
  }
})

test('the preview frame never navigates to content on its own, not by a meta refresh, and a navigation its parent starts is refused or recovered', async () => {
  const { app, window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = join(workspace.path, 'refresh.md')
  writeFileSync(
    path,
    [
      '<meta http-equiv="refresh" content="0;url=https://example.invalid/">',
      '',
      '<meta http-equiv="refresh" content="0">',
      '',
      'REFRESH-MARKER',
    ].join('\n'),
    'utf8',
  )

  try {
    await recordNavigations(app)
    await openPinned(window, path)
    // Counted from before the first render, so a refresh that got through and was recovered shows as a second frame.
    await watchAddedFrames(window)
    await turnPreviewOn(window, 'REFRESH-MARKER')

    // A refresh to the page's own URL would reload the shell and drop both stamps.
    await stampFrame(window, 'refresh')
    await expectFrameStays(window, 'REFRESH-MARKER', 'a document with meta refresh', 'refresh', 1, {
      soft: true,
      note: () => navigations(app),
    })

    // An edit re-renders into the same document: the stamps survive and the new text shows.
    await window.locator('.editor-pane .view-lines').click()
    await window.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End')
    await window.keyboard.type(' EDITED-REFRESH')
    await expectFrameShows(window, 'EDITED-REFRESH', 'editing a document with meta refresh')
    await expectFrameStays(window, 'EDITED-REFRESH', 'after an edit past the debounce', 'refresh', 1, { note: () => navigations(app) })

    // The parent drives the frame, so neither the rewrite nor the sandbox is in the way. What refuses it is the app
    // CSP's `frame-src blob:` or main's frame request rule: the CSP runs first, and either way Chromium commits an error
    // page that the view replaces. So the frame is recovered, and main's record must show a refusal code, never a DNS
    // failure — which is what `example.invalid` gets with both defences gone. This proves "the CSP or the rule", not
    // the rule alone; the rule's own proof is its unit table.
    // No blob: case. A blob the parent can mint is `blob:file:///…`, which the rule allows on purpose (the PDF
    // preview), and a blob of another origin cannot be minted here.
    await expectFrameShows(window, 'EDITED-REFRESH', 'before sending the frame to https://example.invalid/', () => navigations(app))
    await watchAddedFrames(window)
    await stampFrame(window, 'https')
    await sendFrameTo(window, 'https://example.invalid/')
    await expectFrameRecovers(window, 'EDITED-REFRESH', 'the parent sent the frame to https://example.invalid/', 'https', {
      soft: true,
      note: () => navigations(app),
    })
    const outcome = await navigationOutcome(app, 'https://example.invalid')
    const refused = outcome.failCodes.some((code) => code === ERR_BLOCKED_BY_CSP || code === ERR_BLOCKED_BY_CLIENT)
    const why = `the parent sent the frame to https://example.invalid/: ${JSON.stringify(outcome)}; ${await navigations(app)}`
    expect.soft(refused, `${why} — no refusal code (-30 CSP or -20 blocked by client) was recorded`).toBe(true)
    expect.soft(outcome.failCodes, `${why} — the request reached DNS, so nothing refused it`).not.toContain(ERR_NAME_NOT_RESOLVED)
    expect.soft(outcome.completed, `${why} — a request for it completed`).toBe(0)
    expect.soft(outcome.committedOK, `${why} — it committed with a 2xx response`).toBe(0)

    // An about:blank navigation makes no request, so main never sees it and it commits. It carries nothing: no script
    // (sandbox), no network, no text. What matters is that the view puts the document back.
    await expectFrameShows(window, 'EDITED-REFRESH', 'before sending the frame to about:blank?steward-probe', () => navigations(app))
    await watchAddedFrames(window)
    await stampFrame(window, 'about')
    await sendFrameTo(window, 'about:blank?steward-probe')
    await expectFrameRecovers(window, 'EDITED-REFRESH', 'the parent sent the frame to about:blank?steward-probe', 'about', {
      soft: true,
      note: () => navigations(app),
    })
  } finally {
    await saveNavigationLog(app, 'https').catch(() => undefined)
    await close()
  }
})

test('a document that shadows DOM members still renders, scrolls to a fragment, and routes a link in a form', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = join(workspace.path, 'shadow.md')
  const other = join(workspace.path, 'target.md')
  writeFileSync(other, 'TARGET-MARKER\n', 'utf8')
  writeFileSync(
    path,
    [
      '<img name="body"> <img name="getElementById"> <img name="getElementsByTagName">',
      '',
      'SHADOW-MARKER',
      '',
      '[jump to the end](#end-of-shadow)',
      '',
      '<form name="addEventListener"><img name="localName">FORM-TEXT <a href="target.md">form link</a></form>',
      '',
      FILLER,
      '',
      '## End of shadow',
    ].join('\n'),
    'utf8',
  )

  try {
    await openPinned(window, path)
    await turnPreviewOn(window, 'SHADOW-MARKER')

    // An exception in the view's click listener is reported to the parent page, which is its realm.
    const pageErrors: string[] = []
    window.on('pageerror', (error) => pageErrors.push(String(error)))

    // The rewrite strips form controls, so this arrives from the parent, into the rendered form. It shadows the
    // form's `closest`, which the click listener calls when the click lands on the form's own text.
    const shadowed = await window.evaluate((selector) => {
      const doc = document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!
      const form = Element.prototype.querySelector.call(doc.documentElement, 'form') as HTMLFormElement | null
      if (form === null) return 'no form rendered'
      const input = doc.createElement('input')
      input.name = 'closest'
      form.append(input)
      // `instanceof` would compare against the parent's realm, so the element kind is read through the prototype.
      const body = (doc as unknown as Record<string, unknown>).body
      const localName = Object.getOwnPropertyDescriptor(Element.prototype, 'localName')!.get!
      return {
        body: typeof body === 'object' && body !== null ? localName.call(body) : String(body),
        closest: typeof (form as unknown as Record<string, unknown>).closest,
        heading: Document.prototype.getElementById.call(doc, 'user-content-end-of-shadow') !== null,
      }
    }, FRAME)
    // Proves the document really shadows what it names; otherwise the rest would prove nothing.
    expect(shadowed, `the document did not shadow the members it names: ${JSON.stringify(shadowed)}`).toEqual({
      body: 'img',
      closest: 'object',
      heading: true,
    })

    await expectFragmentScroll(window, 'jump to the end', 'user-content-end-of-shadow', 'a fragment link in a shadowing document')

    // A click on the form's own text: the target is the form, whose `closest` is the input.
    await setFrameScrollTop(window, 0)
    await clickInFrame(window, 'FORM-TEXT')

    // The second click's tab is the positive control: an error from the first is reported before it.
    await clickInFrame(window, 'form link')
    await expect(fileTab(window, other, true), 'the link inside the shadowing form did not open target.md').toHaveCount(1)
    expect(pageErrors, 'the click listener threw on a form whose members are shadowed').toEqual([])
  } finally {
    await close()
  }
})

test('the split drags from either edge of the divider, resets on a double-click, and persists app-wide', async () => {
  const { window, workspaces, configDir, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = join(workspace.path, 'split.md')
  writeFileSync(path, `SPLIT-MARKER\n\n${FILLER}\n`, 'utf8')
  const split = window.locator('.viewer-body > .splitter--columns')
  const divider = window.locator('.viewer-body > .splitter--columns > .splitter__divider')
  const editor = window.locator('.viewer-body > .splitter--columns > .editor-pane')
  const width = async (locator: Locator, name: string): Promise<number> => {
    const box = await locator.boundingBox()
    if (box === null) throw new Error(`the ${name} has no box`)
    return box.width
  }
  const storedRatio = (): Promise<number> =>
    window.evaluate(() => (window as unknown as { steward: { uiState: { markdownPreviewRatio(): Promise<number> } } }).steward.uiState.markdownPreviewRatio())
  const drag = async (fromX: number, byX: number): Promise<void> => {
    const box = (await divider.boundingBox())!
    const y = box.y + box.height / 2
    await window.mouse.move(fromX, y)
    await window.mouse.down()
    await window.mouse.move(fromX + byX, y, { steps: 8 })
    await window.mouse.up()
  }

  try {
    await openPinned(window, path)
    const bodyWidth = await width(window.locator('.viewer-body'), 'viewer body')
    await turnPreviewOn(window, 'SPLIT-MARKER')
    const splitWidth = await width(split, 'split')
    expect(splitWidth - 6, `the viewer is ${splitWidth}px wide, too narrow for two 200px sides to move`).toBeGreaterThan(480)
    const start = await width(editor, 'editor')
    expect(Math.abs(start - (splitWidth - 6) / 2), `the split did not start even: editor ${start} of ${splitWidth}`).toBeLessThan(3)

    // From the preview side of the divider, leftwards over the editor.
    let box = (await divider.boundingBox())!
    await drag(box.x + box.width - 1, -30)
    const narrower = await width(editor, 'editor')
    expect(Math.abs(start - 30 - narrower), `a drag from the preview-side edge moved the editor from ${start} to ${narrower}`).toBeLessThan(4)

    // From the editor side, rightwards across the frame: pointer capture has to hold over the iframe.
    box = (await divider.boundingBox())!
    await drag(box.x + 1, 60)
    const wider = await width(editor, 'editor')
    expect(Math.abs(narrower + 60 - wider), `a drag across the frame moved the editor from ${narrower} to ${wider}`).toBeLessThan(4)
    const expected = wider / (splitWidth - 6)
    const dragged = await eventually(storedRatio, (ratio) => Math.abs(ratio - expected) < 0.01, 5_000)
    expect(Math.abs(dragged - expected), `stored ratio ${dragged}, editor share on screen ${expected}`).toBeLessThan(0.01)
    expect(existsSync(join(configDir, 'markdown-preview-ratio.json')), 'no ratio file in the Steward config dir').toBe(true)

    await divider.dblclick()
    const reset = await eventually(() => width(editor, 'editor'), (value) => Math.abs(value - (splitWidth - 6) / 2) < 3, 5_000)
    expect(Math.abs(reset - (splitWidth - 6) / 2), `after a double-click the editor is ${reset} of ${splitWidth}`).toBeLessThan(3)
    const resetRatio = await eventually(storedRatio, (ratio) => ratio === 0.5, 5_000)
    expect(resetRatio, 'the reset was not persisted').toBe(0.5)
    expect(JSON.parse(readFileSync(join(configDir, 'markdown-preview-ratio.json'), 'utf8'))).toBe(0.5)

    // Each side takes its own clicks. The click is retried rather than made once: `automaticLayout`
    // re-lays the editor out from a ResizeObserver, so for a moment after the reset above Monaco's
    // geometry is still the pre-reset one and it discards a click in the part that just moved. A
    // reader cannot click inside that window; a test arriving straight off a `dblclick` can.
    await expect(async () => {
      await window.locator('.editor-pane .view-lines').click()
      await expect(
        window.locator('.editor-pane .monaco-editor.focused'),
        'a click in the editor beside the preview did not focus it',
      ).toHaveCount(1, { timeout: 1_000 })
    }).toPass({ timeout: 10_000 })

    await previewToggle(window).click()
    await expect(split, 'turning the preview off left the split').toHaveCount(0)
    const alone = await width(window.locator('.viewer-body > .editor-pane'), 'editor')
    expect(Math.abs(alone - bodyWidth), `the editor is ${alone}px of a ${bodyWidth}px body with the preview off`).toBeLessThan(2)
  } finally {
    await close()
  }
})

/** A one-page 600×150 pt PDF with correct cross-reference offsets. */
function onePagePDF(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 150] >>',
  ]
  // The second line is the binary marker real PDFs carry. Without it this file is valid UTF-8 and opens as text.
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(out.length)
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

/*
 * Main's frame request rule allows `blob:file:///` and Chromium's PDF viewer, in case it sees their requests; the
 * record says whether it does. The signal is main's frame tree:
 * the embed's blob frame and the viewer frame inside it both exist. Pixels are no signal — the hidden test window does
 * not paint the out-of-process plugin into `capturePage`.
 */
test('the PDF preview still loads its viewer under the frame request rule', async () => {
  const { app, window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = join(workspace.path, 'page.pdf')
  writeFileSync(path, onePagePDF())

  try {
    await recordNavigations(app)
    await workspaceRow(window, WORKSPACE.name).click()
    // Written after launch: wait for the tree to list it before clicking.
    await expect(treeRow(window, path), 'the file tree never listed page.pdf').toHaveCount(1)
    await treeRow(window, path).click()
    const viewer = await eventually(
      () =>
        window.evaluate(() => {
          const column = document.querySelector('.file-viewer')
          return {
            embeds: document.querySelectorAll('embed.viewer-pdf').length,
            activeTab: document.querySelector('[role="tab"][aria-selected="true"][data-path]')?.getAttribute('data-path') ?? null,
            viewerText: (column?.querySelector('.viewer-body') as HTMLElement | null)?.innerText ?? null,
            classes: Array.from(column?.querySelectorAll('.viewer-body *') ?? [], (element) => element.className).filter((name) => typeof name === 'string' && name !== ''),
          }
        }),
      (state) => state.embeds === 1,
      15_000,
    )
    expect(viewer.embeds, `the PDF pane never mounted its embed; viewer ${JSON.stringify(viewer)}`).toBe(1)

    const frameURLs = async (): Promise<string[]> =>
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]!.webContents.mainFrame.framesInSubtree.map((frame) => frame.url),
      )
    const loaded = (urls: string[]): boolean =>
      urls.some((url) => url.startsWith('blob:file:///')) && urls.some((url) => url.startsWith(PDF_VIEWER_ORIGIN))
    const urls = await eventually(frameURLs, loaded, 30_000)
    expect(loaded(urls), `the PDF embed never held both its blob:file:/// frame and the viewer frame; frames ${JSON.stringify(urls)}; ${await navigations(app)}`).toBe(true)
  } finally {
    await saveNavigationLog(app, 'pdf').catch(() => undefined)
    await close()
  }
})

interface ClipboardContents {
  readonly text: string
  readonly html: string
  /** What `read()` reported, for a failure message. */
  readonly types: readonly string[]
}

/**
 * The clipboard's plain text and HTML, read in main. Electron's clipboard is the promise-based W3C shape, so its HTML
 * is the `text/html` entry of `read()`, the successor of the old `readHTML()`.
 */
async function clipboardContents(app: ElectronApplication): Promise<ClipboardContents> {
  return await app.evaluate(async ({ clipboard }) => {
    const items = await clipboard.read()
    let html = ''
    for (const item of items) {
      if (item.types.includes('text/html')) html = await ((await item.getType('text/html')) as Blob).text()
    }
    return { text: await clipboard.readText(), html, types: items.flatMap((item) => item.types) }
  })
}

const SAVED_CLIPBOARD = '__stewardSavedClipboard'

/**
 * Keeps the user's whole clipboard in main — every item, every type, its data as `read()` gave it — so it can be written
 * back as it was. It stays in main because a Blob does not survive the trip to the test. A clipboard that cannot be read
 * fails the test here, before anything changes it.
 */
async function saveClipboard(app: ElectronApplication): Promise<void> {
  await app.evaluate(async ({ clipboard }, key) => {
    const items = await clipboard.read()
    const saved = await Promise.all(
      items.map(async (item) => {
        const entries: Record<string, unknown> = {}
        for (const type of item.types) entries[type] = await item.getType(type)
        return entries
      }),
    )
    // An item can come back with no types at all — a pasteboard entry Electron reports but cannot
    // read. `new ClipboardItem({})` throws "at least one MIME type is required", which failed the
    // test in `restoreClipboard` for a clipboard the test had not touched. Dropping those here
    // leaves the existing empty-clipboard branch to clear, which is the closest an unreadable item
    // can be put back.
    ;(globalThis as Record<string, unknown>)[key] = saved.filter((entries) => Object.keys(entries).length > 0)
  }, SAVED_CLIPBOARD)
}

/**
 * Writes the saved clipboard back. Only a closed app is excused, since it has nothing left to restore through; any
 * other failure is thrown, because the user's clipboard may now hold what the test put there.
 */
async function restoreClipboard(app: ElectronApplication): Promise<void> {
  try {
    await app.evaluate(async ({ clipboard, ClipboardItem }, key) => {
      const store = globalThis as Record<string, unknown>
      const saved = store[key] as Array<Record<string, Blob | Electron.ClipboardBookmark>> | undefined
      if (saved === undefined) return
      if (saved.length === 0) clipboard.clear()
      else await clipboard.write(saved.map((entries) => new ClipboardItem(entries)))
      delete store[key]
    }, SAVED_CLIPBOARD)
  } catch (error) {
    if (/has been closed|Target closed|Connection closed/i.test(String(error))) return
    throw new Error(`the user's clipboard may not have been restored: ${String(error)}`)
  }
}

/** Restores the clipboard, then closes the app whatever the restore did, then reports a failed restore. */
async function restoreClipboardAndClose(app: ElectronApplication, close: () => Promise<void>): Promise<void> {
  let failure: unknown = null
  try {
    await restoreClipboard(app)
  } catch (error) {
    failure = error
  }
  await close()
  if (failure !== null) throw failure
}

const CLIPBOARD_SENTINEL = 'STEWARD-CLIPBOARD-SENTINEL'

async function setClipboardText(app: ElectronApplication, text: string): Promise<void> {
  await app.evaluate(async ({ clipboard }, value) => await clipboard.writeText(value), text)
}

/** What the frame has selected, and whether the frame is what the page has focused. */
async function frameSelection(window: Page): Promise<{ selected: string; frameFocused: boolean }> {
  return await window.evaluate((selector) => {
    const frame = document.querySelector<HTMLIFrameElement>(selector)!
    const selection = Document.prototype.getSelection.call(frame.contentDocument!)
    return { selected: selection === null ? '' : selection.toString(), frameFocused: document.activeElement === frame }
  }, FRAME)
}

/** The rendered HTML a copy of the document must carry: its heading as an element, with the heading's text. */
const COPIED_HEADING = /<h1\b[^>]*>\s*COPY-HEADING\s*<\/h1>/

function copiedDocument(contents: ClipboardContents): boolean {
  return COPIED_HEADING.test(contents.html) && contents.text.includes('COPY-HEADING') && contents.text.includes('Copy body words')
}

test('the preview copies its rendered HTML through the Edit menu roles, ⌘A and ⌘C, and its context menu', async () => {
  await withClipboard(async () => {
    const { app, window, workspaces, close } = await launchApp()
    const workspace = fixtureWorkspace(workspaces)
    const path = join(workspace.path, 'copy.md')
    writeFileSync(path, '# COPY-HEADING\n\nCopy body words with **bold** text and [a link](https://example.invalid/copied), [a jump](#copy-heading) and [a file](my%20notes.md).\n', 'utf8')

    try {
      await saveClipboard(app)
      await openPinned(window, path)
      await turnPreviewOn(window, 'COPY-HEADING')
      const frameBox = await window.locator(FRAME).boundingBox()
      if (frameBox === null) throw new Error('the preview frame has no box')
      // Below the short document: no text under the pointer, so a right-click there selects nothing.
      const empty = { x: frameBox.x + frameBox.width / 2, y: frameBox.y + frameBox.height - 20 }

      const clearFrameSelection = async (): Promise<void> => {
        await window.evaluate((selector) => {
          const frame = document.querySelector<HTMLIFrameElement>(selector)!
          Document.prototype.getSelection.call(frame.contentDocument!)?.removeAllRanges()
        }, FRAME)
      }
      const selectsDocument = (state: { selected: string }): boolean =>
        state.selected.includes('COPY-HEADING') && state.selected.includes('Copy body words')
      const copiedSource = (contents: ClipboardContents): boolean =>
        contents.text.includes('# COPY-HEADING') || contents.text.includes('**bold**')

      // The Edit menu roles. Select All and Copy call these on the window's webContents, which picks the focused frame in
      // the browser process; a role item's own click() does nothing from main (see copy.spec.ts), so this is its reachable half.
      const roles = await app.evaluate(({ Menu }) => {
        const edit = Menu.getApplicationMenu()?.items.find((item) => item.label === 'Edit')
        return (edit?.submenu?.items ?? []).map((item) => (item.role ?? '').toLowerCase())
      })
      expect(roles, `the Edit menu roles are ${JSON.stringify(roles)}`).toEqual(expect.arrayContaining(['selectall', 'copy']))
      await setClipboardText(app, CLIPBOARD_SENTINEL)
      await window.mouse.click(empty.x, empty.y)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.selectAll())
      const selectedByRole = await eventually(() => frameSelection(window), selectsDocument, 5_000)
      expect(
        selectsDocument(selectedByRole),
        `webContents.selectAll() after a click in the frame did not select the rendered document there: ${JSON.stringify(selectedByRole)}`,
      ).toBe(true)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.copy())
      const byRole = await eventually(() => clipboardContents(app), copiedDocument, 5_000)
      expect(copiedDocument(byRole), `webContents.copy() did not put the rendered document on the clipboard; clipboard ${JSON.stringify(byRole)}`).toBe(true)
      expect(copiedSource(byRole), `webContents.copy() copied the markdown source; clipboard ${JSON.stringify(byRole)}`).toBe(false)
      expect(byRole.html, 'a copied link lost its target').toContain('href="https://example.invalid/copied"')
      expect(byRole.html, 'a copied link points at the app page').not.toContain('index.html')
      expect(byRole.html, 'a copied in-page link lost its document').toContain(`href="${pathToFileURL(path).href}#copy-heading"`)
      expect(byRole.html, 'a copied file link lost its target').toContain(`href="${pathToFileURL(join(workspace.path, 'my notes.md')).href}"`)

      // The keys as Playwright sends them: Chromium's editing commands in the renderer's focused frame. A second real path,
      // so it is checked softly and the menu cases still run if it fails.
      await clearFrameSelection()
      await setClipboardText(app, CLIPBOARD_SENTINEL)
      await window.mouse.click(empty.x, empty.y)
      await window.keyboard.press('ControlOrMeta+A')
      const selectedByKey = await eventually(() => frameSelection(window), selectsDocument, 5_000)
      expect.soft(selectsDocument(selectedByKey), `⌘A did not select the rendered document in the frame: ${JSON.stringify(selectedByKey)}`).toBe(true)
      await window.keyboard.press('ControlOrMeta+C')
      const byKey = await eventually(() => clipboardContents(app), copiedDocument, 5_000)
      expect.soft(copiedDocument(byKey), `⌘C did not put the rendered document on the clipboard; clipboard ${JSON.stringify(byKey)}`).toBe(true)
      expect.soft(copiedSource(byKey), `⌘C copied the markdown source, not the rendered text; clipboard ${JSON.stringify(byKey)}`).toBe(false)

      // The context menu, opened with nothing selected.
      await clearFrameSelection()
      await setClipboardText(app, CLIPBOARD_SENTINEL)
      await window.mouse.click(empty.x, empty.y, { button: 'right' })
      await window.getByRole('menuitem', { name: 'Select All' }).click()
      await expect(window.getByRole('menu', { includeHidden: true }), 'picking Select All left the menu open').toHaveCount(0)
      const selectedByMenu = await eventually(
        () => frameSelection(window),
        (state) => state.selected.includes('COPY-HEADING') && state.selected.includes('Copy body words'),
        5_000,
      )
      expect(
        selectedByMenu.selected.includes('COPY-HEADING') && selectedByMenu.selected.includes('Copy body words'),
        `the menu's Select All did not select the rendered document: ${JSON.stringify(selectedByMenu)}`,
      ).toBe(true)

      // Inside the selection a right-click keeps it, so Copy copies the rendered HTML.
      await clickInFrame(window, 'COPY-HEADING', 'right')
      expect((await clipboardContents(app)).text, 'the clipboard changed before Copy was picked').toBe(CLIPBOARD_SENTINEL)
      await window.getByRole('menuitem', { name: 'Copy', exact: true }).click()
      const byMenu = await eventually(() => clipboardContents(app), copiedDocument, 5_000)
      expect(
        copiedDocument(byMenu),
        `the menu's Copy did not put the rendered document on the clipboard; clipboard ${JSON.stringify(byMenu)}, frame selection ${JSON.stringify(await frameSelection(window))}`,
      ).toBe(true)
    } finally {
      await restoreClipboardAndClose(app, close)
    }
  })
})

/** The editor's visible text, with Monaco's rendered spaces made plain again. */
async function editorText(window: Page): Promise<string> {
  return ((await window.locator('.editor-pane .view-lines').textContent()) ?? '').replace(/\u00a0/g, ' ')
}

test('a URL pasted over a word in a markdown file makes a link, and one undo restores the word', async () => {
  await withClipboard(async () => {
    const { app, window, workspaces, close } = await launchApp()
    const workspace = fixtureWorkspace(workspaces)
    const path = join(workspace.path, 'paste.md')
    writeFileSync(path, 'Visit LINKWORD today\n', 'utf8')
    const url = 'https://example.invalid/page'

    try {
      await saveClipboard(app)
      await openPinned(window, path)
      const before = await eventually(() => editorText(window), (text) => text.includes('Visit LINKWORD today'), 5_000)
      expect(before, 'the editor never showed the document').toContain('Visit LINKWORD today')

      // Select LINKWORD with the keyboard: the start of the document, past "Visit ", then eight characters.
      await window.locator('.editor-pane .view-lines').click()
      await window.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home')
      for (let i = 0; i < 'Visit '.length; i++) await window.keyboard.press('ArrowRight')
      for (let i = 0; i < 'LINKWORD'.length; i++) await window.keyboard.press('Shift+ArrowRight')
      await setClipboardText(app, url)
      await window.keyboard.press('ControlOrMeta+V')

      const linked = `Visit [LINKWORD](${url}) today`
      const pasted = await eventually(() => editorText(window), (text) => text.includes(linked), 5_000)
      expect(pasted, `pasting a URL over the selected word left the editor showing ${JSON.stringify(pasted)}`).toContain(linked)

      await window.keyboard.press('ControlOrMeta+Z')
      const undone = await eventually(() => editorText(window), (text) => text.includes('Visit LINKWORD today'), 5_000)
      expect(undone, `one undo after the link paste left the editor showing ${JSON.stringify(undone)}`).toContain('Visit LINKWORD today')
      expect(undone, `one undo left part of the link behind: ${JSON.stringify(undone)}`).not.toContain('](')
    } finally {
      await restoreClipboardAndClose(app, close)
    }
  })
})

test('a mermaid block renders as a styled SVG diagram, a document cannot set its CSS, and one that does not parse stays as code', async () => {
  const { window, workspaces, close } = await launchApp()
  const workspace = fixtureWorkspace(workspaces)
  const path = join(workspace.path, 'flow.md')
  writeFileSync(
    path,
    [
      'FLOW-MARKER',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[FLOW-NODE-A] --> B[FLOW-NODE-B]',
      '```',
      '',
      '```mermaid',
      'this is not a diagram',
      '```',
      '',
      '```mermaid',
      'sequenceDiagram',
      '  SEQ-ALICE->>SEQ-BOB: SEQ-HELLO',
      '```',
      '',
      '```mermaid',
      // Mermaid scopes a diagram's CSS to the diagram's id, but `:is()` keeps that id and still matches on the app's DOM.
      '%%{init: {"themeCSS": "g:is(html:has(body) *) { background-image: url(https://example.invalid/app-window.png) }"}}%%',
      'flowchart LR',
      '  X[INIT-NODE]',
      '```',
      '',
      '```mermaid',
      '---',
      'config:',
      '  themeCSS: "g:is(html:has(body) *) { background-image: url(https://example.invalid/front-matter.png) }"',
      '---',
      'flowchart LR',
      '  Z[CONFIG-NODE]',
      '```',
      '',
    ].join('\n'),
    'utf8',
  )
  const diagrams = (): Promise<{ labels: string[]; styled: boolean[]; code: string[]; leftInApp: number }> =>
    window.evaluate((selector) => {
      const doc = document.querySelector<HTMLIFrameElement>(selector)!.contentDocument!
      const svgs = Array.from(doc.querySelectorAll('body > svg'))
      return {
        labels: svgs.map((svg) => svg.textContent ?? ''),
        styled: svgs.map((svg) => svg.querySelector(':scope > style') !== null),
        code: Array.from(doc.querySelectorAll('pre > code.language-mermaid'), (code) => code.textContent ?? ''),
        // Mermaid draws into the app's own body, and a broken diagram once left its error drawing there.
        leftInApp: document.querySelectorAll('[id*="steward-mermaid"]').length,
      }
    }, FRAME)

  // Mermaid draws in the app's window, whose CSP lets an https image load, so a document's CSS there could report what it matched.
  const requests: string[] = []
  window.on('request', (request) => {
    if (request.url().includes('example.invalid')) requests.push(request.url())
  })

  try {
    await openPinned(window, path)
    await turnPreviewOn(window, 'FLOW-MARKER')
    const state = await eventually(diagrams, (value) => value.labels.length === 4)
    expect(state.labels.length, `the diagrams never rendered: ${JSON.stringify(state)}`).toBe(4)
    const [flow, sequence, init, config] = state.labels
    expect(flow).toContain('FLOW-NODE-A')
    expect(flow).toContain('FLOW-NODE-B')
    expect(sequence, 'a sequence diagram lost its labels').toContain('SEQ-HELLO')
    expect(init).toContain('INIT-NODE')
    expect(config).toContain('CONFIG-NODE')
    expect(state.styled, "a diagram lost its stylesheet: its `init` block still set the diagram's CSS").toEqual([true, true, true, true])
    expect(requests, "a document's CSS made the app window fetch").toEqual([])
    expect(state.code, 'the broken block did not stay as code').toEqual(['this is not a diagram\n'])
    expect(state.leftInApp, 'a render left elements in the app window').toBe(0)
  } finally {
    await close()
  }
})
