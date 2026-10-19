import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FRAME_CSP,
  FRAME_TOKENS,
  inertRewrite,
  MarkdownPreviewView,
  markdownPreviewShell,
  type PreviewLink,
  type PreviewPlace,
} from '../../../src/renderer/markdownPreview.ts'
import { markdownHTML } from '../../../src/shared/markdownHTML.ts'
import { markdownResourceURL } from '../../../src/shared/markdownResourceURL.ts'
import { until } from '../helpers/wait.ts'

/*
 * happy-dom enforces neither CSP nor `sandbox`, loads no image and runs no navigation. These tests prove the
 * DOM logic only: what the rewrite leaves, where a click is routed, how the body is swapped and recovered. That a
 * script does not run, an image does or does not load, and the frame does not navigate is proven in e2e.
 */

const PLACE: PreviewPlace = { workspaceID: 'Ws-A1', workspaceRoot: '/Users/me/repo', documentPath: '/Users/me/repo/docs/README.md' }

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

function rewritten(html: string): { doc: Document; links: Map<Element, PreviewLink> } {
  const doc = parse(html)
  return { doc, links: inertRewrite(doc, PLACE) }
}

describe('the shell', () => {
  const shell = markdownPreviewShell()
  const doc = parse(shell)

  it('carries the security policy', () => {
    expect(shell).toContain('Content-Security-Policy')
    expect(FRAME_CSP).toContain("script-src 'none'")
    expect(FRAME_CSP).toContain("default-src 'none'")
  })

  it('allows images from https and the resource scheme only', () => {
    expect(FRAME_CSP).toContain('img-src https: stewardx-markdown:;')
    expect(FRAME_CSP).not.toMatch(/'self'|data:|blob:|file:/)
  })

  it('refuses a base and a form target', () => {
    expect(FRAME_CSP).toContain("base-uri 'none'")
    expect(FRAME_CSP).toContain("form-action 'none'")
  })

  it('puts the policy first in the head, before the stylesheet', () => {
    const first = doc.head.firstElementChild!
    expect(first.localName).toBe('meta')
    expect(first.getAttribute('http-equiv')).toBe('Content-Security-Policy')
    expect(first.getAttribute('content')).toBe(FRAME_CSP)
    expect(doc.head.children[1]!.localName).toBe('style')
  })

  it('never carries a base: every URL is made absolute before it reaches the frame', () => {
    expect(shell).not.toContain('<base')
  })

  it('has an empty body and no element id a document could collide with', () => {
    expect(doc.body.childNodes).toHaveLength(0)
    expect(shell).not.toMatch(/\sid=/)
  })

  it('is the same for every document, so it can be written once', () => {
    expect(markdownPreviewShell()).toBe(shell)
  })

  it('takes its colours and fonts from the theme', () => {
    const root = document.documentElement.style
    root.setProperty('--bg', '#102030')
    root.setProperty('--fg', '#a0b0c0')
    root.setProperty('--font-mono', 'Test Mono')
    try {
      const style = parse(markdownPreviewShell()).head.querySelector('style')!.textContent
      // Copied into the frame's own `:root`, which the sheet below then reads through `var()`.
      expect(style).toContain('--bg: #102030;')
      expect(style).toContain('--fg: #a0b0c0;')
      expect(style).toContain('--font-mono: Test Mono;')
    } finally {
      root.removeProperty('--bg')
      root.removeProperty('--fg')
      root.removeProperty('--font-mono')
    }
  })
})

describe('inertRewrite: elements', () => {
  it.each(['meta', 'base', 'link', 'object', 'embed', 'portal', 'script', 'iframe', 'style'])('removes <%s>', (tag) => {
    const { doc } = rewritten(`<p>before</p><div><${tag}></${tag}><p>after</p></div>`)
    expect(doc.getElementsByTagName(tag)).toHaveLength(0)
    expect(doc.body.textContent).toBe('beforeafter')
  })

  it('removes a meta refresh and a base, wherever the parser put them', () => {
    const { doc } = rewritten('<meta http-equiv="refresh" content="0;url=https://example.com/"><base href="https://example.com/"><p>x</p>')
    expect(doc.querySelectorAll('meta, base')).toHaveLength(0)
  })

  it('removes a frameset and its frames', () => {
    const doc = parse('<frameset><frame src="https://example.com/"></frameset>')
    inertRewrite(doc, PLACE)
    expect(doc.querySelectorAll('frameset, frame')).toHaveLength(0)
  })

  it('removes foreignObject and animation elements inside svg', () => {
    const { doc } = rewritten(
      '<svg><foreignObject><p>x</p></foreignObject><a href="#a"><set attributeName="href" to="javascript:alert(1)"></set>' +
        '<animate attributeName="href" values="javascript:alert(1)"></animate></a></svg>',
    )
    const names = Array.from(doc.getElementsByTagName('*'), (e) => e.localName.toLowerCase())
    for (const name of ['foreignobject', 'set', 'animate']) expect(names).not.toContain(name)
  })

  it('keeps harmless raw HTML', () => {
    const { doc } = rewritten('<details><summary>More</summary><p>hidden</p></details><kbd>K</kbd>')
    expect(doc.querySelector('details > summary')!.textContent).toBe('More')
    expect(doc.querySelector('kbd')).not.toBeNull()
  })
})

describe('inertRewrite: form controls', () => {
  it.each([
    ['a file input', '<input type="file">'],
    ['a FILE input', '<input type="FILE">'],
    ['a text input', '<input>'],
    ['a password input', '<input type="password">'],
    ['an image input', '<input type="image" src="pic.png">'],
    ['a submit input', '<input type="submit">'],
    ['a color input', '<input type="color">'],
    ['a button', '<button>go</button>'],
    ['a select', '<select><option>a</option></select>'],
    ['an option', '<option>a</option>'],
    ['a textarea', '<textarea>typed</textarea>'],
    ['a datalist', '<datalist><option value="a"></option></datalist>'],
    ['an output', '<output>1</output>'],
    ['a keygen', '<keygen>'],
  ])('removes %s', (_name, html) => {
    const { doc } = rewritten(`<form><p>before</p>${html}</form>`)
    expect(doc.querySelectorAll('input, button, select, option, textarea, datalist, output, keygen')).toHaveLength(0)
    expect(doc.querySelector('p')!.textContent).toBe('before')
  })

  it('keeps a checkbox, disabled', () => {
    const { doc } = rewritten('<input id="a" type="checkbox" checked><input id="b" type="CheckBox" disabled>')
    for (const id of ['a', 'b']) expect(doc.getElementById(id)!.hasAttribute('disabled')).toBe(true)
  })
})

describe('inertRewrite: attributes', () => {
  it.each([
    ['onerror', '<img id="t" src="https://example.com/a.png" onerror="alert(1)">'],
    ['onclick', '<p id="t" onclick="alert(1)">x</p>'],
    ['ONMOUSEOVER', '<p id="t" ONMOUSEOVER="alert(1)">x</p>'],
    ['onload', '<svg id="t" onload="alert(1)"></svg>'],
    ['srcdoc', '<div id="t" srcdoc="<p>x</p>"></div>'],
    ['srcset', '<img id="t" srcset="https://example.com/a.png 2x">'],
    ['ping', '<a id="t" href="https://example.com" ping="https://example.com/ping">x</a>'],
    ['formaction', '<input id="t" type="checkbox" formaction="https://example.com/">'],
    ['action', '<form id="t" action="https://example.com/"></form>'],
    ['xlink:href', '<svg><use id="t" xlink:href="#icon"></use></svg>'],
    ['poster', '<video id="t" poster="https://example.com/a.png"></video>'],
    ['background', '<table id="t" background="https://example.com/a.png"></table>'],
    ['autofocus', '<input id="t" type="checkbox" autofocus>'],
  ])('strips %s', (attribute, html) => {
    const { doc } = rewritten(html)
    const element = doc.getElementById('t')!
    expect(element).not.toBeNull()
    expect(element.hasAttribute(attribute.toLowerCase())).toBe(false)
  })

  it.each([
    'background:url(https://example.com/a.png)',
    'background: URL ( "x.png" )',
    'background-image:image-set("a.png" 1x)',
    'background:u\\72l(a.png)',
  ])('strips a style that can fetch: %s', (style) => {
    const { doc } = rewritten(`<p id="t" style='${style}'>x</p>`)
    expect(doc.getElementById('t')!.hasAttribute('style')).toBe(false)
  })

  it('keeps a style that cannot fetch', () => {
    const { doc } = rewritten('<p id="t" style="text-align:right">x</p>')
    expect(doc.getElementById('t')!.getAttribute('style')).toBe('text-align:right')
  })

  it.each([
    ['a style', '<p id="t" style="fill:url(#grad)">x</p>', 'style'],
    ['a quoted style', `<p id="t" style='mask: url( "#m" )'>x</p>`, 'style'],
    ['an svg paint', '<svg><rect id="t" fill="url(#grad)"></rect></svg>', 'fill'],
    ['an svg marker', "<svg><path id=\"t\" marker-end=\"url('#arrow')\"></path></svg>", 'marker-end'],
  ])('keeps a same-document url(#id) in %s', (_name, html, attribute) => {
    const { doc } = rewritten(html)
    expect(doc.getElementById('t')!.hasAttribute(attribute)).toBe(true)
  })

  it.each([
    ['a fragment beside a remote url', '<p id="t" style="fill:url(#g); background:url(https://example.com/a.png)">x</p>', 'style'],
    ['a url that only starts with #', '<svg><rect id="t" fill="url(#g) url(x.svg#g)"></rect></svg>', 'fill'],
    ['an escaped fragment', '<p id="t" style="fill:url(\\#g)">x</p>', 'style'],
  ])('still strips %s', (_name, html, attribute) => {
    const { doc } = rewritten(html)
    expect(doc.getElementById('t')!.hasAttribute(attribute)).toBe(false)
  })

  it('strips an svg presentation attribute that references another document', () => {
    const { doc } = rewritten('<svg><rect id="t" fill="url(https://example.com/p.svg#g)" width="4"></rect></svg>')
    const rect = doc.getElementById('t')!
    expect(rect.hasAttribute('fill')).toBe(false)
    expect(rect.getAttribute('width')).toBe('4')
  })

  it('keeps an svg href to a fragment and removes any other', () => {
    const { doc } = rewritten(
      '<svg><use id="fragment" href="#icon"></use><use id="remote" href="https://example.com/s.svg#i"></use>' +
        '<image id="image" href="../secret.png"></image><feImage id="filter" href="https://example.com/a.png"></feImage></svg>',
    )
    expect(doc.getElementById('fragment')!.getAttribute('href')).toBe('#icon')
    for (const id of ['remote', 'image', 'filter']) expect(doc.getElementById(id)!.hasAttribute('href')).toBe(false)
  })

  it('removes href from any other element that is not a link', () => {
    const { doc } = rewritten('<div id="t" href="https://example.com/">x</div>')
    expect(doc.getElementById('t')!.hasAttribute('href')).toBe(false)
  })
})

describe('inertRewrite: image sources', () => {
  const resource = (path: string) => markdownResourceURL(PLACE.workspaceID, path)

  it.each([
    ['a relative image beside the document', 'pic.png', resource('/Users/me/repo/docs/pic.png')],
    ['a relative image in a subfolder, with a space', 'images/a b.png', resource('/Users/me/repo/docs/images/a b.png')],
    ['an explicit ./', './pic.png', resource('/Users/me/repo/docs/pic.png')],
    ['a climb that stays in the workspace', '../logo.png', resource('/Users/me/repo/logo.png')],
    ['an https image', 'https://example.com/badge.svg?x=1', 'https://example.com/badge.svg?x=1'],
    ['a scheme URL into this workspace', resource('/Users/me/repo/a.png'), resource('/Users/me/repo/a.png')],
  ])('keeps %s', (_name, src, expected) => {
    const { doc } = rewritten(`<img src="${src}">`)
    expect(doc.querySelector('img')!.getAttribute('src')).toBe(expected)
  })

  it.each([
    ['a climb to the disk root', '../../../../etc/passwd'],
    ['a climb out of the workspace that keeps the id segment', '../../../outside.png'],
    ['a climb into another workspace', '../../../../../Other-B2/Users/me/other/a.png'],
    ['a scheme URL into another workspace', 'stewardx-markdown://local/Other-B2/Users/me/other/a.png'],
    ['a climb into another workspace whose path lies under this root', '../../../../../Other-B2/Users/me/repo/a.png'],
    ['a scheme URL into another workspace whose path lies under this root', 'stewardx-markdown://local/Other-B2/Users/me/repo/a.png'],
    ['a scheme URL outside this workspace root', 'stewardx-markdown://local/Ws-A1/Users/me/secret.png'],
    ['an encoded climb', 'a%2F..%2F..%2F..%2F..%2Fsecret.png'],
    ['an absolute path', '/etc/passwd'],
    ['http', 'http://example.com/a.png'],
    ['javascript', 'javascript:alert(1)'],
    ['data', 'data:image/png;base64,iVBORw0KGgo='],
    ['file', 'file:///etc/passwd'],
    ['blob', 'blob:file:///x'],
    ['a malformed scheme URL', 'stewardx-markdown:a.png'],
  ])('removes %s', (_name, src) => {
    const { doc } = rewritten(`<img src="${src}">`)
    expect(doc.querySelector('img')!.hasAttribute('src')).toBe(false)
  })

  it('applies the same rule to every element with a src', () => {
    const { doc } = rewritten('<audio id="i" src="file:///etc/passwd"></audio><video id="v" src="pic.mp4"></video>')
    expect(doc.getElementById('i')!.hasAttribute('src')).toBe(false)
    expect(doc.getElementById('v')!.getAttribute('src')).toBe(resource('/Users/me/repo/docs/pic.mp4'))
  })
})

describe('inertRewrite: links', () => {
  function link(href: string): { target: PreviewLink | undefined; href: string | null } {
    const { doc, links } = rewritten(`<a href="${href}">x</a>`)
    const anchor = doc.querySelector('a')!
    return { target: links.get(anchor), href: anchor.getAttribute('href') }
  }

  it.each<[string, string, PreviewLink, string | null]>([
    ['an in-page anchor', '#install-it', { kind: 'fragment', fragment: 'install-it' }, 'file:///Users/me/repo/docs/README.md#install-it'],
    ['an encoded anchor', '#caf%C3%A9', { kind: 'fragment', fragment: 'caf%C3%A9' }, 'file:///Users/me/repo/docs/README.md#caf%C3%A9'],
    ['an empty anchor', '#', { kind: 'fragment', fragment: '' }, 'file:///Users/me/repo/docs/README.md'],
    ['a project file', 'other.md', { kind: 'file', path: '/Users/me/repo/docs/other.md' }, 'file:///Users/me/repo/docs/other.md'],
    ['a project file with an anchor', '../AGENTS.md#rules', { kind: 'file', path: '/Users/me/repo/AGENTS.md' }, 'file:///Users/me/repo/AGENTS.md#rules'],
    ['a web link', 'https://example.com/a', { kind: 'external', url: 'https://example.com/a' }, 'https://example.com/a'],
    ['an http link', 'http://example.com/', { kind: 'external', url: 'http://example.com/' }, 'http://example.com/'],
    ['a mail link', 'mailto:me@example.com', { kind: 'external', url: 'mailto:me@example.com' }, 'mailto:me@example.com'],
    ['a file outside the workspace', '../../../../etc/hosts', { kind: 'none' }, null],
    ['an absolute path', '/etc/hosts', { kind: 'none' }, null],
    ['another workspace', 'stewardx-markdown://local/Other-B2/Users/me/other/a.md', { kind: 'none' }, null],
    ['another workspace under the same folder', 'stewardx-markdown://local/Other-B2/Users/me/repo/a.md', { kind: 'none' }, null],
    ['javascript', 'javascript:alert(1)', { kind: 'none' }, null],
    ['file', 'file:///etc/hosts', { kind: 'none' }, null],
    ['data', 'data:text/html,x', { kind: 'none' }, null],
    ['ftp', 'ftp://example.com/', { kind: 'none' }, null],
    ['a file with a space', 'my%20notes.md', { kind: 'file', path: '/Users/me/repo/docs/my notes.md' }, 'file:///Users/me/repo/docs/my%20notes.md'],
  ])('routes %s', (_name, href, expected, rendered) => {
    const result = link(href)
    expect(result.target).toEqual(expected)
    expect(result.href).toBe(rendered)
  })

  it('rewrites an image inline with text and an image inside a link, and routes the link', () => {
    const { doc, links } = rewritten(markdownHTML('see ![icon](pic.png) here\n\n[![badge](./images/b.png)](https://example.com)'))
    const [inline, badge] = Array.from(doc.querySelectorAll('img'), (img) => img.getAttribute('src'))
    expect(inline).toBe(markdownResourceURL(PLACE.workspaceID, '/Users/me/repo/docs/pic.png'))
    expect(badge).toBe(markdownResourceURL(PLACE.workspaceID, '/Users/me/repo/docs/images/b.png'))
    expect(links.get(doc.querySelector('a')!)).toEqual({ kind: 'external', url: 'https://example.com/' })
  })

  it('routes an image map area like a link', () => {
    const { doc, links } = rewritten('<map name="m"><area href="other.md"></map>')
    expect(links.get(doc.querySelector('area')!)).toEqual({ kind: 'file', path: '/Users/me/repo/docs/other.md' })
  })

  it('ignores a routing attribute the document wrote itself', () => {
    const { doc, links } = rewritten('<a data-path="/Users/me/repo/x.md" data-href="https://example.com">x</a>')
    expect(links.get(doc.querySelector('a')!)).toBeUndefined()
  })
})

// -- the view --------------------------------------------------------------------------------------------------

interface Harness {
  view: MarkdownPreviewView
  opened: string[]
  external: string[]
  frame(): HTMLIFrameElement
  doc(): Document
}

const views: MarkdownPreviewView[] = []

afterEach(() => {
  for (const view of views.splice(0)) view.dispose()
  document.body.replaceChildren()
})

function mount(place: PreviewPlace = PLACE): Harness {
  const opened: string[] = []
  const external: string[] = []
  const view = new MarkdownPreviewView({
    ...place,
    openFile: (path) => opened.push(path),
    openExternal: (url) => external.push(url),
  })
  views.push(view)
  document.body.append(view.el)
  const frame = () => view.el.querySelector('iframe')!
  return { view, opened, external, frame, doc: () => frame().contentDocument! }
}

function frameBody(harness: Harness): HTMLElement {
  return harness.doc().body
}

async function shows(harness: Harness, text: string): Promise<void> {
  await until(() => harness.frame().contentDocument?.body?.textContent?.includes(text) === true)
  expect(frameBody(harness).textContent).toContain(text)
}

function click(element: Node, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init })
  element.dispatchEvent(event)
  return event
}

describe('MarkdownPreviewView: the frame', () => {
  it('is sandboxed with allow-same-origin and nothing else, and carries the shell', () => {
    const { frame } = mount()
    expect(frame().getAttribute('sandbox')).toBe('allow-same-origin')
    expect(frame().getAttribute('srcdoc')).toBe(markdownPreviewShell())
  })

  it('renders the first body into the shell once it loads', async () => {
    const harness = mount()
    harness.view.update('# Title\n\ntext')
    await shows(harness, 'Title')
    expect(harness.doc().querySelector('h1')!.id).toBe('user-content-title')
    expect(harness.doc().head.firstElementChild!.getAttribute('content')).toBe(FRAME_CSP)
  })

  it('swaps in place on an edit: same document, no reload', async () => {
    const harness = mount()
    harness.view.update('first')
    await shows(harness, 'first')
    const doc = harness.doc()
    const marker = doc.createElement('i')
    doc.head.append(marker)
    harness.view.update('second')
    expect(harness.doc()).toBe(doc)
    expect(frameBody(harness).textContent).toContain('second')
    expect(marker.isConnected).toBe(true)
  })

  it('does not rewrite the body for an unchanged document', async () => {
    const harness = mount()
    harness.view.update('same')
    await shows(harness, 'same')
    const paragraph = harness.doc().querySelector('p')
    harness.view.update('same')
    expect(harness.doc().querySelector('p')).toBe(paragraph)
  })

  it('writes a rewritten body: no script, handler or unsafe source survives into the frame', async () => {
    const harness = mount()
    harness.view.update('<img src="../../../../etc/passwd" onerror="alert(1)">\n\n<meta http-equiv="refresh" content="0;url=https://example.com/">\n\ntext')
    await shows(harness, 'text')
    const img = harness.doc().querySelector('img')!
    expect(img.hasAttribute('src')).toBe(false)
    expect(img.hasAttribute('onerror')).toBe(false)
    expect(frameBody(harness).querySelector('meta')).toBeNull()
    expect(harness.doc().querySelectorAll('meta')).toHaveLength(1)
  })

  it('parses the body alone: a stray end tag cannot close anything of the shell', async () => {
    const harness = mount()
    harness.view.update('</body></html><p>after</p>')
    await shows(harness, 'after')
    expect(harness.doc().body.querySelector('p')!.textContent).toBe('after')
    expect(harness.doc().head.firstElementChild!.getAttribute('content')).toBe(FRAME_CSP)
  })

  it('keeps an opened details open across a render', async () => {
    const harness = mount()
    harness.view.update('<details><summary>More</summary>\n\nhidden\n\n</details>\n\nv1')
    await shows(harness, 'v1')
    harness.doc().querySelector('details')!.open = true
    harness.view.update('<details><summary>More</summary>\n\nhidden\n\n</details>\n\nv2')
    expect(frameBody(harness).textContent).toContain('v2')
    expect(harness.doc().querySelector('details')!.open).toBe(true)
  })

  it('keeps a closed details closed across a render, even when the source says open', async () => {
    const harness = mount()
    harness.view.update('<details open><summary>More</summary>\n\nhidden\n\n</details>\n\nv1')
    await shows(harness, 'v1')
    harness.doc().querySelector('details')!.open = false
    harness.view.update('<details open><summary>More</summary>\n\nhidden\n\n</details>\n\nv2')
    expect(frameBody(harness).textContent).toContain('v2')
    expect(harness.doc().querySelector('details')!.open).toBe(false)
  })

  it('carries details state by position; a new disclosure keeps what its source says', async () => {
    const harness = mount()
    const one = '<details><summary>A</summary>\n\na\n\n</details>'
    harness.view.update(`${one}\n\nv1`)
    await shows(harness, 'v1')
    harness.doc().querySelector('details')!.open = true
    harness.view.update(`${one}\n\n<details open><summary>B</summary>\n\nb\n\n</details>\n\n<details><summary>C</summary>\n\nc\n\n</details>\n\nv2`)
    expect(Array.from(harness.doc().querySelectorAll('details'), (d) => d.open)).toEqual([true, true, false])
  })

  it('applies an edit made while the frame loads, and lets it be withdrawn', async () => {
    const harness = mount()
    harness.view.update('first')
    harness.view.update('typed')
    harness.view.update('first')
    await shows(harness, 'first')
    expect(frameBody(harness).textContent).not.toContain('typed')
  })

  it('rebuilds a frame whose body died under it and shows the next update', async () => {
    const harness = mount()
    harness.view.update('first')
    await shows(harness, 'first')
    const oldFrame = harness.frame()
    const doc = harness.doc()
    doc.documentElement.removeChild(doc.body)
    harness.view.update('second')
    await shows(harness, 'second')
    expect(harness.frame()).not.toBe(oldFrame)
    expect(harness.frame().getAttribute('sandbox')).toBe('allow-same-origin')
  })

  it('stops rebuilding a frame that dies before each render lands, after three tries', async () => {
    const harness = mount()
    harness.view.update('first')
    await shows(harness, 'first')
    const kill = (frame: HTMLIFrameElement) => {
      const doc = frame.contentDocument
      if (doc?.body) doc.documentElement.removeChild(doc.body)
    }
    const frames = new Set<EventTarget>([harness.frame()])
    // Settles on the first load the view answers without building another frame.
    const settled = new Promise<void>((resolve) => {
      // Capture on the container runs before the view's own load listener on the frame; a listener added to the
      // frame here runs after it.
      harness.view.el.addEventListener('load', (event) => {
        const frame = event.target as HTMLIFrameElement
        frames.add(frame)
        kill(frame)
        frame.addEventListener('load', () => {
          if (harness.frame() === frame || frames.size > 10) resolve()
        }, { once: true })
      }, true)
    })
    kill(harness.frame())
    harness.view.update('second')
    await settled
    expect(frames.size).toBe(4)
    expect(harness.frame().contentDocument?.body ?? null).toBeNull()
  })

  it('gives a frame that rendered a fresh recovery budget', async () => {
    const harness = mount()
    harness.view.update('v0')
    await shows(harness, 'v0')
    for (let i = 1; i <= 4; i++) {
      const doc = harness.doc()
      doc.documentElement.removeChild(doc.body)
      harness.view.update(`v${i}`)
      await shows(harness, `v${i}`)
    }
  })

  it('picks up a re-attached frame and shows the latest document', async () => {
    const harness = mount()
    harness.view.update('first')
    await shows(harness, 'first')
    const oldDoc = harness.doc()
    harness.view.el.remove()
    harness.view.update('moved')
    document.body.append(harness.view.el)
    await shows(harness, 'moved')
    expect(harness.doc()).not.toBe(oldDoc)
  })

  it('never writes into a load that is not its shell', async () => {
    const harness = mount()
    harness.view.update('first')
    await shows(harness, 'first')
    const frame = harness.frame()
    frame.remove()
    frame.setAttribute('srcdoc', '<html><head></head><body>foreign</body></html>')
    harness.view.el.append(frame)
    await until(() => harness.frame() !== frame)
    expect(harness.frame()).not.toBe(frame)
    expect(harness.frame().getAttribute('srcdoc')).toBe(markdownPreviewShell())
    await shows(harness, 'first')
  })

  it('never writes into a load whose policy is not the shell\'s', async () => {
    const harness = mount()
    harness.view.update('first')
    await shows(harness, 'first')
    const frame = harness.frame()
    frame.remove()
    frame.setAttribute('srcdoc', '<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>foreign</body></html>')
    harness.view.el.append(frame)
    await until(() => harness.frame() !== frame)
    expect(harness.frame()).not.toBe(frame)
    await shows(harness, 'first')
  })

  it('is a fresh frame for another document', async () => {
    const first = mount()
    first.view.update('<details><summary>S</summary>\n\nx\n\n</details>\n\none')
    await shows(first, 'one')
    first.doc().querySelector('details')!.open = true
    const second = mount({ ...PLACE, documentPath: '/Users/me/repo/other.md' })
    second.view.update('<details><summary>S</summary>\n\nx\n\n</details>\n\ntwo')
    await shows(second, 'two')
    expect(second.doc()).not.toBe(first.doc())
    expect(second.doc().querySelector('details')!.open).toBe(false)
  })

  it('removes its element on dispose', () => {
    const { view } = mount()
    view.dispose()
    expect(view.el.isConnected).toBe(false)
  })
})

describe('MarkdownPreviewView: clicks', () => {
  async function loaded(markdown: string, place: PreviewPlace = PLACE): Promise<Harness> {
    const harness = mount(place)
    harness.view.update(`${markdown}\n\nloaded-marker`)
    await shows(harness, 'loaded-marker')
    return harness
  }

  /** Records scrolls through the prototype, which is where the view calls it. */
  function scrolls(): string[] {
    const scrolled: string[] = []
    vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.id)
    })
    return scrolled
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function anchor(harness: Harness, text: string): Element {
    return Array.from(harness.doc().querySelectorAll('a, area')).find((a) => a.textContent === text || a.getAttribute('alt') === text)!
  }

  it('opens a project file as a tab, and does not follow the link', async () => {
    const harness = await loaded('[other](other.md) and [agents](../AGENTS.md#rules)')
    expect(click(anchor(harness, 'other')).defaultPrevented).toBe(true)
    click(anchor(harness, 'agents'))
    expect(harness.opened).toEqual(['/Users/me/repo/docs/other.md', '/Users/me/repo/AGENTS.md'])
    expect(harness.external).toEqual([])
  })

  it('sends web and mail links out, and nothing else', async () => {
    const harness = await loaded('[web](https://example.com/a) [plain](http://example.com/) <a href="mailto:me@example.com">mail</a>')
    for (const text of ['web', 'plain', 'mail']) expect(click(anchor(harness, text)).defaultPrevented).toBe(true)
    expect(harness.external).toEqual(['https://example.com/a', 'http://example.com/', 'mailto:me@example.com'])
    expect(harness.opened).toEqual([])
  })

  it('does nothing for a link outside the workspace or with another scheme, and still cancels it', async () => {
    const harness = await loaded(
      '[hosts](/etc/hosts) [up](../../../../etc/hosts) <a href="javascript:alert(1)">js</a> <a href="file:///etc/hosts">file</a> [ftp](ftp://example.com/)',
    )
    for (const text of ['hosts', 'up', 'js', 'file', 'ftp']) expect(click(anchor(harness, text)).defaultPrevented).toBe(true)
    expect(harness.opened).toEqual([])
    expect(harness.external).toEqual([])
  })

  it('routes a click on an element inside a link', async () => {
    const harness = await loaded('[**bold** other](other.md)')
    click(harness.doc().querySelector('a strong')!)
    expect(harness.opened).toEqual(['/Users/me/repo/docs/other.md'])
  })

  it('routes an image map area', async () => {
    const harness = await loaded('<map name="m"><area alt="zone" href="other.md"></map>')
    click(anchor(harness, 'zone'))
    expect(harness.opened).toEqual(['/Users/me/repo/docs/other.md'])
  })

  it('scrolls to a heading by its prefixed id first', async () => {
    const harness = await loaded('<p id="install">decoy</p>\n\n# Install\n\n[jump](#install)')
    const scrolled = scrolls()
    expect(click(anchor(harness, 'jump')).defaultPrevented).toBe(true)
    expect(scrolled).toEqual(['user-content-install'])
    expect(harness.opened).toEqual([])
  })

  it('falls back to an id the document wrote, and decodes the fragment', async () => {
    const harness = await loaded('<a id="café">here</a> <p id="user-content-">decoy</p>\n\n[jump](#caf%C3%A9) [nowhere](#missing) [empty](#)')
    const scrolled = scrolls()
    for (const text of ['jump', 'nowhere', 'empty']) click(anchor(harness, text))
    expect(scrolled).toEqual(['café'])
  })

  it('does not cancel a click outside a link, so a summary still opens', async () => {
    const harness = await loaded('<details><summary>More</summary>\n\nx\n\n</details>')
    expect(click(harness.doc().querySelector('summary')!).defaultPrevented).toBe(false)
  })

  it('cancels a middle click and a form submission', async () => {
    const harness = await loaded('[other](other.md)\n\n<form><button>go</button></form>')
    const aux = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })
    anchor(harness, 'other').dispatchEvent(aux)
    expect(aux.defaultPrevented).toBe(true)
    expect(harness.opened).toEqual([])
    const submit = new Event('submit', { bubbles: true, cancelable: true })
    harness.doc().querySelector('form')!.dispatchEvent(submit)
    expect(submit.defaultPrevented).toBe(true)
  })

  /*
   * A document's markup can shadow members of the objects it lives in (`<img name="getElementById">`,
   * `<input name="closest">` in a form). happy-dom implements no named property access, so these tests stand in for
   * it with own properties that throw: they prove the view reads every such member through the prototype. That
   * Chromium's real shadowing is defeated is proven by the preview e2e.
   */
  describe('with members shadowed on the instance', () => {
    const SHADOWED = () => {
      throw new Error('read a shadowed member')
    }
    const shadow = (target: object, names: string[]) => {
      for (const name of names) Object.defineProperty(target, name, { get: SHADOWED, configurable: true })
    }

    it('routes and scrolls when the frame document is shadowed', async () => {
      const harness = await loaded('# Target\n\n[jump](#target) [other](other.md)')
      shadow(harness.doc(), ['body', 'head', 'getElementById'])
      shadow(harness.doc().querySelector('h1')!, ['scrollIntoView'])
      const scrolled = scrolls()
      click(anchor(harness, 'jump'))
      click(anchor(harness, 'other'))
      expect(scrolled).toEqual(['user-content-target'])
      expect(harness.opened).toEqual(['/Users/me/repo/docs/other.md'])
    })

    it('adopts a loading shell whose members are shadowed', async () => {
      const harness = mount()
      // Capture on the container runs before the view's own load listener.
      harness.view.el.addEventListener('load', (event) => {
        const doc = (event.target as HTMLIFrameElement).contentDocument!
        shadow(doc, ['body', 'head', 'addEventListener'])
        shadow(Element.prototype.querySelector.call(doc.documentElement, 'head')!, ['firstElementChild'])
      }, true)
      harness.view.update('adopted')
      await until(() => harness.frame().contentDocument?.documentElement.textContent?.includes('adopted') === true)
      expect(harness.frame().contentDocument!.documentElement.textContent).toContain('adopted')
    })

    it('routes a click whose target is shadowed', async () => {
      const harness = await loaded('[**bold** other](other.md)')
      const strong = harness.doc().querySelector('a strong')!
      shadow(strong, ['closest', 'nodeType'])
      expect(click(strong).defaultPrevented).toBe(true)
      const text: Node = strong.firstChild!
      shadow(text, ['nodeType', 'parentElement'])
      expect(click(text).defaultPrevented).toBe(true)
      expect(harness.opened).toEqual(['/Users/me/repo/docs/other.md', '/Users/me/repo/docs/other.md'])
    })

    it('renders from a parsed document whose members are shadowed', async () => {
      const parse = DOMParser.prototype.parseFromString
      vi.spyOn(DOMParser.prototype, 'parseFromString').mockImplementation(function (this: DOMParser, ...args) {
        const parsed = parse.apply(this, args)
        const body = parsed.body
        shadow(parsed, ['body', 'getElementsByTagName'])
        shadow(body, ['childNodes'])
        return parsed
      })
      try {
        const harness = mount()
        harness.view.update('<img src="file:///etc/passwd">\n\nrendered')
        await shows(harness, 'rendered')
        expect(harness.doc().querySelector('img')!.hasAttribute('src')).toBe(false)
      } finally {
        vi.restoreAllMocks()
      }
    })

    it('rewrites an element whose members are shadowed', () => {
      const doc = parse('<form id="f" action="https://example.com/" onsubmit="x()"><a id="a" href="other.md">x</a></form><meta id="m">')
      shadow(doc.getElementById('f')!, ['attributes', 'getAttribute', 'setAttribute', 'removeAttribute', 'remove'])
      shadow(doc.getElementById('a')!, ['setAttribute'])
      shadow(doc.getElementById('m')!, ['remove'])
      const links = inertRewrite(doc, PLACE)
      const form = doc.querySelector('form')!
      expect(Element.prototype.hasAttribute.call(form, 'action')).toBe(false)
      expect(Element.prototype.hasAttribute.call(form, 'onsubmit')).toBe(false)
      expect(links.get(doc.querySelector('a')!)).toEqual({ kind: 'file', path: '/Users/me/repo/docs/other.md' })
      expect(doc.querySelector('meta')).toBeNull()
    })
  })

  it('uses the routes of the current render, not a stale one', async () => {
    const harness = await loaded('[go](one.md)')
    harness.view.update('[go](two.md)\n\nloaded-marker')
    click(anchor(harness, 'go'))
    expect(harness.opened).toEqual(['/Users/me/repo/docs/two.md'])
  })
})

describe('MarkdownPreviewView: the context menu', () => {
  const commands: Array<{ name: string; doc: Document }> = []

  beforeEach(() => {
    commands.length = 0
    // happy-dom has no execCommand; the view calls it through the prototype, so that is where it is recorded.
    Object.defineProperty(Document.prototype, 'execCommand', {
      configurable: true,
      writable: true,
      value: function (this: Document, name: string) {
        commands.push({ name, doc: this })
        return true
      },
    })
  })

  afterEach(() => {
    delete (Document.prototype as { execCommand?: unknown }).execCommand
    vi.restoreAllMocks()
  })

  async function loaded(markdown: string): Promise<Harness> {
    const harness = mount()
    harness.view.update(`${markdown}\n\nloaded-marker`)
    await shows(harness, 'loaded-marker')
    return harness
  }

  /** A right-click as input delivers it. happy-dom marks no event trusted, so the flag is set by hand. */
  function rightClick(target: Node, init: MouseEventInit = {}, trusted = true): MouseEvent {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...init })
    if (trusted) Object.defineProperty(event, 'isTrusted', { value: true })
    target.dispatchEvent(event)
    return event
  }

  function items(): Array<{ label: string; disabled: boolean }> {
    return Array.from(document.querySelectorAll('.file-tree-menu__item'), (item) => ({
      label: item.textContent ?? '',
      disabled: item.getAttribute('aria-disabled') === 'true',
    }))
  }

  function pick(label: string): void {
    const item = Array.from(document.querySelectorAll('.file-tree-menu__item')).find((element) => element.textContent === label)!
    item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  }

  it('offers Copy, disabled with nothing selected, and Select All', async () => {
    const harness = await loaded('some words')
    const event = rightClick(frameBody(harness))
    expect(event.defaultPrevented).toBe(true)
    expect(items()).toEqual([
      { label: 'Copy', disabled: true },
      { label: 'Select All', disabled: false },
    ])
    pick('Copy')
    expect(commands).toEqual([])
  })

  it('enables Copy over a selection, and copies from the frame document', async () => {
    const harness = await loaded('some words')
    harness.doc().getSelection()!.selectAllChildren(frameBody(harness))
    rightClick(frameBody(harness))
    expect(items()).toEqual([
      { label: 'Copy', disabled: false },
      { label: 'Select All', disabled: false },
    ])
    pick('Copy')
    expect(commands.map(({ name, doc }) => [name, doc === harness.doc()])).toEqual([['copy', true]])
    expect(document.querySelector('.file-tree-menu')).toBeNull()
  })

  it('selects all in the frame document', async () => {
    const harness = await loaded('some words')
    rightClick(frameBody(harness))
    pick('Select All')
    expect(commands.map(({ name, doc }) => [name, doc === harness.doc()])).toEqual([['selectAll', true]])
  })

  it('opens nothing for an event a script built', async () => {
    const harness = await loaded('some words')
    const event = rightClick(frameBody(harness), {}, false)
    expect(document.querySelector('.file-tree-menu')).toBeNull()
    expect(event.defaultPrevented).toBe(false)
  })

  it('places the menu where the pointer is in the parent, not in the frame', async () => {
    const harness = await loaded('some words')
    vi.spyOn(harness.frame(), 'getBoundingClientRect').mockReturnValue(new DOMRect(300, 100, 400, 500))
    rightClick(frameBody(harness), { clientX: 20, clientY: 30 })
    const menu = document.querySelector<HTMLElement>('.file-tree-menu')!
    expect([menu.style.left, menu.style.top]).toEqual(['320px', '130px'])
  })

  it('closes on Escape pressed in the frame, and on no other key', async () => {
    const harness = await loaded('some words')
    rightClick(frameBody(harness))
    frameBody(harness).dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    expect(document.querySelectorAll('.file-tree-menu')).toHaveLength(1)
    frameBody(harness).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(document.querySelectorAll('.file-tree-menu')).toHaveLength(0)
  })

  it('closes on a press in the frame, on a second right-click, and on dispose', async () => {
    const harness = await loaded('some words')
    rightClick(frameBody(harness))
    frameBody(harness).dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(document.querySelectorAll('.file-tree-menu')).toHaveLength(0)
    rightClick(frameBody(harness))
    rightClick(frameBody(harness))
    expect(document.querySelectorAll('.file-tree-menu')).toHaveLength(1)
    harness.view.dispose()
    expect(document.querySelectorAll('.file-tree-menu')).toHaveLength(0)
  })

  it('reads the selection and runs commands through the prototype when the document shadows them', async () => {
    const harness = await loaded('some words')
    harness.doc().getSelection()!.selectAllChildren(frameBody(harness))
    for (const name of ['getSelection', 'execCommand']) {
      Object.defineProperty(harness.doc(), name, {
        configurable: true,
        get: () => {
          throw new Error('read a shadowed member')
        },
      })
    }
    rightClick(harness.doc().documentElement)
    expect(items()[0]).toEqual({ label: 'Copy', disabled: false })
    pick('Copy')
    expect(commands.map(({ name }) => name)).toEqual(['copy'])
  })
})

// The frame is its own document, so each token it uses is copied across with a fallback for the
// moment before the app's stylesheet applies. Two spellings of one value drift apart silently: the
// fallback is what a retint would leave behind.
describe('the frame’s token fallbacks', () => {
  it('match what theme.css sets, token for token', () => {
    // Comments stripped first: a brace inside one would end `:root` early and read as a missing
    // token, and whitespace is collapsed so wrapping a long font stack is not a failure.
    const theme = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'src', 'renderer', 'theme.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    const root = theme.slice(theme.indexOf(':root {'), theme.indexOf('}', theme.indexOf(':root {')))
    const spaces = (value: string): string => value.replace(/\s+/g, ' ').trim()
    const defined = new Map(
      [...root.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, spaces(value!)]),
    )

    expect(FRAME_TOKENS.length).toBeGreaterThan(0)
    for (const [name, fallback] of FRAME_TOKENS) {
      expect(defined.get(name), `theme.css defines no ${name}`).toBe(spaces(fallback))
    }
  })
})
