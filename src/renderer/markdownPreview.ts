import { isWithin } from '../shared/filePath.ts'
import { markdownHTML } from '../shared/markdownHTML.ts'
import {
  MARKDOWN_SCHEME,
  markdownBaseURL,
  markdownResourceURL,
  parseMarkdownResourceURL,
} from '../shared/markdownResourceURL.ts'
import { h, themeValue, type View } from './dom.ts'
import { openContextMenu } from './fileTreeMenu.ts'
import { renderDiagram } from './mermaid.ts'

/**
 * The frame's own policy. A srcdoc frame also inherits the app's policy, and a load must pass both, so this is
 * the narrower of the two. No `'self'`: the frame's origin is the app's `file://`, and `'self'` would admit any
 * file on disk as an image.
 */
export const FRAME_CSP =
  `default-src 'none'; script-src 'none'; img-src https: ${MARKDOWN_SCHEME}:; style-src 'unsafe-inline'; ` +
  `base-uri 'none'; form-action 'none'`

/**
 * The frame is its own document, so it inherits nothing from the app's stylesheet: every token the
 * preview uses is copied across at build time and the sheet below then reads them like any other.
 * The fallbacks are what the app's own theme sets, for a shell built before the stylesheet applies.
 */
export const FRAME_TOKENS: ReadonlyArray<readonly [string, string]> = [
  ['--bg', '#111113'],
  ['--fg', '#ededef'],
  ['--fg-muted', '#a9a9b2'],
  ['--bg-elevated', '#18181c'],
  ['--surface', '#26262c'],
  ['--border', '#222227'],
  ['--link', '#9cc2ff'],
  ['--radius-sm', '6px'],
  ['--text-md', '15px'],
  ['--font-ui', 'ui-sans-serif, -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", sans-serif'],
  ['--font-mono', '"SF Mono", ui-monospace, Menlo, Monaco, "Courier New", monospace'],
]

/** The frame's document: the policy first, so it governs everything after it, then the stylesheet, and no body content. */
export function markdownPreviewShell(): string {
  const tokens = FRAME_TOKENS.map(([name, fallback]) => `  ${name}: ${themeValue(name) ?? fallback};`).join('\n')
  return `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">
<style>
:root {
  color-scheme: dark;
${tokens}
}
body {
  margin: 0;
  padding: 24px;
  background: var(--bg);
  color: var(--fg);
  font: var(--text-md)/1.6 var(--font-ui);
  user-select: text;
  overflow-wrap: break-word;
}
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
h1, h2, h3, h4, h5, h6 { margin: 28px 0 14px; font-weight: 600; line-height: 1.25; }
h1 { font-size: 1.9em; padding-bottom: .3em; border-bottom: 1px solid var(--border); }
h2 { font-size: 1.45em; padding-bottom: .3em; border-bottom: 1px solid var(--border); }
h3 { font-size: 1.2em; }
h4 { font-size: 1em; }
h5 { font-size: .875em; }
h6 { font-size: .85em; color: var(--fg-muted); }
:is(h1, h2, h3, h4, h5, h6):first-child { margin-top: 0; }
p, blockquote, ul, ol, dl, table, pre, details { margin: 0 0 16px; }
ul, ol { padding-left: 2em; }
li + li { margin-top: .25em; }
li > ul, li > ol { margin: .25em 0 0; }
.task-list-item { list-style: none; }
.task-list-item-checkbox { margin: 0 .4em .25em -1.4em; }
blockquote { padding: 0 1em; color: var(--fg-muted); border-left: .25em solid var(--border); }
hr { height: 1px; margin: 28px 0; background: var(--border); border: 0; }
hr.footnotes-sep { display: none; }
code, tt {
  padding: .2em .4em;
  margin: 0;
  font-size: 85%;
  background: var(--surface);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
}
pre {
  padding: 16px;
  overflow: auto;
  font-size: 85%;
  line-height: 1.45;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
pre > code { padding: 0; margin: 0; font-size: 100%; background: transparent; border-radius: 0; }
table { border-spacing: 0; border-collapse: collapse; display: block; width: max-content; max-width: 100%; overflow: auto; }
th, td { padding: 6px 13px; border: 1px solid var(--border); }
th { font-weight: 600; }
tr:nth-child(2n) { background: var(--bg-elevated); }
img { max-width: 100%; box-sizing: border-box; background: transparent; }
summary { cursor: default; font-weight: 600; }
kbd {
  display: inline-block; padding: 3px 5px; font-size: 11px; line-height: 10px;
  color: var(--fg); background: var(--bg-elevated); border: 1px solid var(--surface); border-radius: var(--radius-sm);
}
.footnotes { font-size: .85em; color: var(--fg-muted); border-top: 1px solid var(--border); padding-top: 16px; }
</style>
</head>
<body></body></html>`
}

export interface PreviewPlace {
  readonly workspaceID: string
  readonly workspaceRoot: string
  /** The markdown file's absolute path; relative links resolve against its folder. */
  readonly documentPath: string
}

/** Where a click on a link goes. The frame never follows an `href` itself. */
export type PreviewLink =
  | { readonly kind: 'fragment'; readonly fragment: string }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'none' }

const REMOVED_ELEMENTS = new Set([
  'meta', 'base', 'link', 'object', 'embed', 'frame', 'frameset', 'portal', 'script', 'iframe', 'style',
  'foreignobject', 'animate', 'animatemotion', 'animatetransform', 'set', 'discard',
  'button', 'select', 'textarea', 'option', 'datalist', 'output', 'keygen',
])

const REMOVED_ATTRIBUTES = new Set([
  'srcdoc', 'srcset', 'ping', 'formaction', 'action', 'xlink:href', 'poster', 'background', 'autofocus',
])

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
/** CSS that can fetch: `url(`, `image-set(`, `@import`, or an escape that could spell any of them. */
const CSS_FETCH = /url\s*\(|image-set|@import|\\/i
/** `url(#id)` names an element of the same document, such as an SVG gradient, and fetches nothing. */
const FRAGMENT_URL = /url\(\s*(['"]?)#[^'"()\\\s]*\1\s*\)/gi

function cssFetches(value: string): boolean {
  return CSS_FETCH.test(value.replace(FRAGMENT_URL, ''))
}

/*
 * A document's markup can shadow members of the objects it lives in: `<img name="body">` replaces `document.body`,
 * `<input name="closest">` replaces `form.closest`. So every member read on a parsed or frame document, or on an
 * element whose kind the document chose, goes through the prototype, never through the instance.
 */
function member(proto: object, name: string): PropertyDescriptor {
  for (let current: object | null = proto; current !== null; current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name)
    if (descriptor) return descriptor
  }
  throw new Error(`no ${name}`)
}

const get =
  <T>(proto: object, name: string) =>
  (target: object): T =>
    member(proto, name).get!.call(target) as T
const method =
  <A extends unknown[], R>(proto: object, name: string) =>
  (target: object, ...args: A): R =>
    (member(proto, name).value as (...args: A) => R).apply(target, args)

const dom = {
  body: get<HTMLElement | null>(Document.prototype, 'body'),
  head: get<HTMLHeadElement | null>(Document.prototype, 'head'),
  getElementById: method<[string], Element | null>(Document.prototype, 'getElementById'),
  getElementsByTagName: method<[string], HTMLCollectionOf<Element>>(Document.prototype, 'getElementsByTagName'),
  querySelectorAll: method<[string], NodeListOf<Element>>(Document.prototype, 'querySelectorAll'),
  createElementNS: method<[string, string], Element>(Document.prototype, 'createElementNS'),
  textContent: get<string | null>(Node.prototype, 'textContent'),
  addEventListener: method<[string, (event: Event) => void, AddEventListenerOptions], void>(EventTarget.prototype, 'addEventListener'),
  getSelection: method<[], Selection | null>(Document.prototype, 'getSelection'),
  execCommand: method<[string], boolean>(Document.prototype, 'execCommand'),
  nodeType: get<number>(Node.prototype, 'nodeType'),
  parentElement: get<Element | null>(Node.prototype, 'parentElement'),
  childNodes: get<NodeListOf<ChildNode>>(Node.prototype, 'childNodes'),
  localName: get<string>(Element.prototype, 'localName'),
  namespaceURI: get<string | null>(Element.prototype, 'namespaceURI'),
  attributes: get<NamedNodeMap>(Element.prototype, 'attributes'),
  firstElementChild: get<Element | null>(Element.prototype, 'firstElementChild'),
  closest: method<[string], Element | null>(Element.prototype, 'closest'),
  getAttribute: method<[string], string | null>(Element.prototype, 'getAttribute'),
  setAttribute: method<[string, string], void>(Element.prototype, 'setAttribute'),
  removeAttribute: method<[string], void>(Element.prototype, 'removeAttribute'),
  remove: method<[], void>(Element.prototype, 'remove'),
  replaceWith: method<[Node], void>(Element.prototype, 'replaceWith'),
  prepend: method<[Node], void>(Element.prototype, 'prepend'),
  scrollIntoView: method<[], void>(Element.prototype, 'scrollIntoView'),
}
const EXTERNAL_SCHEMES = new Set(['http:', 'https:', 'mailto:'])

/**
 * Makes a parsed document safe to move into the frame, and returns where each link goes. The document must come
 * from `DOMParser`, which loads nothing. A click is routed by the returned map, never by an attribute, so a
 * document cannot pick its own route. The `href` carries the same target only for a copy or a drag.
 */
export function inertRewrite(doc: Document, place: PreviewPlace): Map<Element, PreviewLink> {
  const base = markdownBaseURL(place.workspaceID, place.documentPath) ?? undefined
  const links = new Map<Element, PreviewLink>()
  for (const element of Array.from(dom.getElementsByTagName(doc, '*'))) {
    const name = dom.localName(element).toLowerCase()
    const type = dom.getAttribute(element, 'type')?.toLowerCase()
    // A checkbox is a task list's; any other control could open a picker or take typing.
    if (REMOVED_ELEMENTS.has(name) || (name === 'input' && type !== 'checkbox')) {
      dom.remove(element)
      continue
    }
    if (name === 'input') dom.setAttribute(element, 'disabled', '')
    const isSVG = dom.namespaceURI(element) === SVG_NAMESPACE
    for (const { name: attribute, value } of Array.from(dom.attributes(element))) {
      const lower = attribute.toLowerCase()
      if (lower.startsWith('on') || REMOVED_ATTRIBUTES.has(lower) || ((lower === 'style' || isSVG) && cssFetches(value))) {
        dom.removeAttribute(element, attribute)
      }
    }
    const src = dom.getAttribute(element, 'src')
    if (src !== null) {
      const image = imageURL(src, base, place)
      if (image === null) dom.removeAttribute(element, 'src')
      else dom.setAttribute(element, 'src', image)
    }
    const href = dom.getAttribute(element, 'href')
    if (href === null) continue
    if (name === 'a' || name === 'area') {
      const link = routeLink(href, base, place)
      links.set(element, link)
      const target = linkHref(link, resolve(href, base)?.hash ?? '', place)
      if (target === null) dom.removeAttribute(element, 'href')
      else dom.setAttribute(element, 'href', target)
    } else if (!href.startsWith('#')) {
      dom.removeAttribute(element, 'href')
    }
  }
  return links
}

/**
 * The target a link carries in the frame, for a copy or a drag. Always absolute: Chromium's copy resolves a relative
 * `href`, `#x` included, against the app's own page. The frame never follows it: the app's `frame-src` and main's
 * request rule both refuse a navigation there.
 */
function linkHref(link: PreviewLink, hash: string, place: PreviewPlace): string | null {
  if (link.kind === 'none') return null
  if (link.kind === 'external') return link.url
  const path = link.kind === 'file' ? link.path : place.documentPath
  return `file://${path.split('/').map(encodeURIComponent).join('/')}${hash}`
}

function resolve(raw: string, base: string | undefined): URL | null {
  try {
    return new URL(raw, base)
  } catch {
    return null
  }
}

/** The workspace file a scheme URL names, or `null` when it names another workspace or climbs out of this one. */
function workspaceFile(url: URL, place: PreviewPlace): string | null {
  const target = parseMarkdownResourceURL(url.href)
  if (target === null || target.workspaceID !== place.workspaceID) return null
  return isWithin(target.path, place.workspaceRoot) ? target.path : null
}

function imageURL(raw: string, base: string | undefined, place: PreviewPlace): string | null {
  const url = resolve(raw, base)
  if (url === null) return null
  if (url.protocol === 'https:') return url.href
  if (url.protocol !== `${MARKDOWN_SCHEME}:`) return null
  const path = workspaceFile(url, place)
  return path === null ? null : markdownResourceURL(place.workspaceID, path)
}

function routeLink(raw: string, base: string | undefined, place: PreviewPlace): PreviewLink {
  const url = resolve(raw, base)
  if (url === null) return { kind: 'none' }
  if (EXTERNAL_SCHEMES.has(url.protocol)) return { kind: 'external', url: url.href }
  if (url.protocol !== `${MARKDOWN_SCHEME}:`) return { kind: 'none' }
  const fragment = url.hash.slice(1)
  url.hash = ''
  if (url.href === base) return { kind: 'fragment', fragment }
  const path = workspaceFile(url, place)
  return path === null ? { kind: 'none' } : { kind: 'file', path }
}

export interface MarkdownPreviewOptions extends PreviewPlace {
  openFile(path: string): void
  /** Main opens only `http:`, `https:` and `mailto:`. */
  openExternal(url: string): void
}

const MAX_RECOVERIES = 3

/**
 * One markdown document, rendered into a sandboxed srcdoc frame. The frame has `allow-same-origin` and no
 * `allow-scripts`: nothing in it runs, and this view, in the parent, holds its DOM. The shell is written once per
 * frame; every render, the first included, replaces the body's children in place, so scroll and focus stay.
 *
 * Its elements are held by reference from the moment the empty shell loads, before any document content exists:
 * never looked up by an id a document can write, nor through the frame document's named properties.
 */
export class MarkdownPreviewView implements View {
  readonly el: HTMLElement
  private frame: HTMLIFrameElement
  private doc: Document | null = null
  private body: HTMLElement | null = null
  private listeners: AbortController | null = null
  private links = new Map<Element, PreviewLink>()
  private shown: string | null = null
  private pending: string | null = null
  private recoveries = 0
  private closeMenu: (() => void) | null = null
  /** Each Mermaid source's SVG markup, or `null` when it failed. Pruned to the shown document's at every swap. */
  private diagrams = new Map<string, string | null>()
  /** Sources being rendered. Mermaid queues renders and cannot cancel one, so a source is never queued twice. */
  private rendering = new Set<string>()

  constructor(private readonly options: MarkdownPreviewOptions) {
    this.frame = this.createFrame()
    this.el = h('div', { class: 'markdown-preview' }, this.frame)
  }

  update(markdown: string): void {
    if (this.isReady()) {
      if (markdown !== this.shown) this.swap(markdown)
      return
    }
    this.pending = markdown
    // Our shell is still the frame's document but its body is gone. A frame that is detached, re-attached or still
    // loading has a load event on its way, which picks up `pending`.
    if (this.doc !== null && this.frame.contentDocument === this.doc) this.recover()
  }

  dispose(): void {
    this.closeMenu?.()
    this.listeners?.abort()
    this.el.remove()
  }

  private createFrame(): HTMLIFrameElement {
    // A srcdoc frame loads when it is inserted, and both attributes are set before that.
    const frame = h('iframe', {
      class: 'markdown-preview__frame',
      title: 'Markdown preview',
      sandbox: 'allow-same-origin',
      srcdoc: markdownPreviewShell(),
    })
    frame.addEventListener('load', () => this.frameLoaded(frame))
    return frame
  }

  private isReady(): boolean {
    return (
      this.doc !== null &&
      this.body !== null &&
      this.frame.contentDocument === this.doc &&
      this.body.isConnected
    )
  }

  private frameLoaded(frame: HTMLIFrameElement): void {
    if (frame !== this.frame) return
    this.listeners?.abort()
    this.listeners = null
    this.doc = null
    this.body = null
    const doc = frame.contentDocument
    // A load that is not our shell (a navigation that got past every other layer) is never written into.
    const body = doc === null ? null : dom.body(doc)
    if (doc === null || body === null || !isShell(doc)) {
      this.recover()
      return
    }
    this.doc = doc
    this.body = body
    this.listen(doc)
    const markdown = this.pending ?? this.shown
    this.pending = null
    this.shown = null
    if (markdown !== null) this.swap(markdown)
  }

  private recover(): void {
    if (!this.el.isConnected || this.recoveries >= MAX_RECOVERIES) return
    this.recoveries++
    this.listeners?.abort()
    this.listeners = null
    this.doc = null
    this.body = null
    const next = this.createFrame()
    this.frame.replaceWith(next)
    this.frame = next
  }

  private swap(markdown: string): void {
    const body = this.body!
    const parsed = new DOMParser().parseFromString(markdownHTML(markdown), 'text/html')
    const styles = this.placeDiagrams(parsed)
    const links = inertRewrite(parsed, this.options)
    // The rewrite removes every `<style>`; a diagram's own comes back only when it cannot fetch.
    for (const [svg, css] of styles) {
      const style = dom.createElementNS(parsed, SVG_NAMESPACE, 'style')
      style.textContent = css
      dom.prepend(svg, style)
    }
    // Carried by position: matching by content would break on the very edit being made.
    const open = Array.from(body.querySelectorAll('details'), (details) => details.open)
    // Inserting adopts each node into the frame's document.
    const parsedBody = dom.body(parsed)
    body.replaceChildren(...(parsedBody === null ? [] : Array.from(dom.childNodes(parsedBody))))
    Array.from(body.querySelectorAll('details')).forEach((details, index) => {
      if (index < open.length) details.open = open[index]!
    })
    this.links = links
    this.shown = markdown
    this.recoveries = 0
  }

  /**
   * Swaps each ```mermaid block whose SVG is ready for that SVG, which the rewrite then treats like any other markup.
   * The rest render in the background and then redraw whichever document is shown by then.
   */
  private placeDiagrams(parsed: Document): Array<[Element, string]> {
    const styles: Array<[Element, string]> = []
    const kept = new Map<string, string | null>()
    const missing = new Set<string>()
    for (const code of Array.from(dom.querySelectorAll(parsed, 'pre > code.language-mermaid'))) {
      const source = dom.textContent(code) ?? ''
      if (!this.diagrams.has(source)) {
        if (!this.rendering.has(source)) missing.add(source)
        continue
      }
      const markup = this.diagrams.get(source)!
      kept.set(source, markup)
      if (markup === null) continue
      const svg = dom.firstElementChild(dom.body(new DOMParser().parseFromString(markup, 'text/html'))!)
      if (svg === null || dom.localName(svg) !== 'svg') continue
      const css = Array.from(svg.querySelectorAll('style'), (style) => style.textContent ?? '').join('\n')
      if (css !== '' && !cssFetches(css)) styles.push([svg, css])
      dom.replaceWith(dom.parentElement(code)!, svg)
    }
    this.diagrams = kept
    if (missing.size > 0) void this.renderDiagrams([...missing])
    return styles
  }

  private async renderDiagrams(sources: string[]): Promise<void> {
    for (const source of sources) this.rendering.add(source)
    const rendered = await Promise.all(sources.map(renderDiagram))
    sources.forEach((source, index) => {
      this.rendering.delete(source)
      this.diagrams.set(source, rendered[index]!)
    })
    // Not only the document that asked: a later one skipped these sources while they were rendering.
    if (this.shown !== null && this.isReady()) this.swap(this.shown)
  }

  private listen(doc: Document): void {
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    dom.addEventListener(doc, 'click', (event) => this.click(event, doc), options)
    dom.addEventListener(doc, 'auxclick', (event) => event.preventDefault(), options)
    dom.addEventListener(doc, 'submit', (event) => event.preventDefault(), options)
    dom.addEventListener(doc, 'contextmenu', (event) => this.contextMenu(event as MouseEvent, doc), options)
    // A press or a key in the frame never reaches the parent document, where the menu listens for both.
    dom.addEventListener(doc, 'mousedown', () => this.closeMenu?.(), options)
    dom.addEventListener(doc, 'keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Escape') this.closeMenu?.()
    }, options)
    this.listeners = controller
  }

  /**
   * Copy and Select All, acting on the frame document so Chromium's own copy writes the HTML. The frame runs no script,
   * so an event there is real input or the parent's own code; `isTrusted` also turns away any event a script built.
   */
  private contextMenu(event: MouseEvent, doc: Document): void {
    if (!event.isTrusted) return
    const selection = dom.getSelection(doc)
    const hasSelection = selection !== null && !selection.isCollapsed
    // The event's coordinates are the frame's; the menu is placed in the parent's.
    const box = this.frame.getBoundingClientRect()
    const at = new MouseEvent('contextmenu', { clientX: box.left + event.clientX, clientY: box.top + event.clientY })
    event.preventDefault()
    this.closeMenu?.()
    this.closeMenu = openContextMenu(at, [
      { label: 'Copy', disabled: !hasSelection, run: () => this.command(doc, 'copy') },
      { label: 'Select All', run: () => this.command(doc, 'selectAll') },
    ])
  }

  /** Focus goes back to the frame first: the menu item took it, and the frame's selection is what the command acts on. */
  private command(doc: Document, name: 'copy' | 'selectAll'): void {
    this.frame.focus()
    dom.execCommand(doc, name)
  }

  private click(event: Event, doc: Document): void {
    const target = event.target as Node | null
    if (target === null) return
    const element = dom.nodeType(target) === 1 ? (target as Element) : dom.parentElement(target)
    // Only a link is cancelled: a click's default also opens a `<summary>`.
    const anchor = element === null ? null : dom.closest(element, 'a, area')
    if (!anchor) return
    event.preventDefault()
    const link = this.links.get(anchor)
    if (link === undefined) return
    if (link.kind === 'external') this.options.openExternal(link.url)
    else if (link.kind === 'file') this.options.openFile(link.path)
    else if (link.kind === 'fragment') scrollToFragment(doc, link.fragment)
  }
}

function isShell(doc: Document): boolean {
  const head = dom.head(doc)
  const first = head === null ? null : dom.firstElementChild(head)
  return (
    first !== null &&
    dom.localName(first) === 'meta' &&
    dom.getAttribute(first, 'http-equiv') === 'Content-Security-Policy' &&
    dom.getAttribute(first, 'content') === FRAME_CSP
  )
}

/** A heading's own id first, as GitHub prefixes it, then the bare name, for an anchor the document wrote itself. */
function scrollToFragment(doc: Document, fragment: string): void {
  let name: string
  try {
    name = decodeURIComponent(fragment)
  } catch {
    return
  }
  if (name === '') return
  const target = dom.getElementById(doc, `user-content-${name}`) ?? dom.getElementById(doc, name)
  if (target !== null) dom.scrollIntoView(target)
}
