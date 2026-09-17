import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { guardBrowserSession, type BrowserSession } from '../../src/main/browserGuard.ts'
import { allowsFrameNavigation, allowsRequest, markdownResourceHandler, previewLinkURL } from '../../src/main/markdownResources.ts'
import { markdownBaseURL, markdownResourceURL } from '../../src/shared/markdownResourceURL.ts'

const ID = 'Ws-A1'
const CAP = 16
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])

let tempDir: string
let root: string
let outside: string

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'stewardx-md-'))
  root = join(tempDir, 'repo')
  outside = join(tempDir, 'outside')
  await mkdir(root)
  await mkdir(outside)
})

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
})

function handler(cap = CAP): (request: Request) => Promise<Response> {
  return markdownResourceHandler(async (id) => (id === ID ? root : null), cap)
}

async function get(url: string, cap = CAP): Promise<Response> {
  return handler(cap)(new Request(url))
}

function urlFor(path: string, id = ID): string {
  return markdownResourceURL(id, path)!
}

describe('markdownResourceHandler', () => {
  it('serves an image inside the root with its type', async () => {
    await writeFile(join(root, 'a.png'), PNG)
    const response = await get(urlFor(join(root, 'a.png')))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG)
  })

  it('serves a path that needed percent-encoding, resolved against the document folder', async () => {
    await mkdir(join(root, 'my docs', 'img #1'), { recursive: true })
    await writeFile(join(root, 'my docs', 'img #1', 'a b.svg'), '<svg/>')
    const base = markdownBaseURL(ID, join(root, 'my docs', 'README.md'))!
    const response = await get(new URL('img%20%231/a%20b.svg', base).href)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/svg+xml')
  })

  it('serves a file of exactly the cap', async () => {
    await writeFile(join(root, 'full.png'), new Uint8Array(CAP))
    expect((await get(urlFor(join(root, 'full.png')))).status).toBe(200)
  })

  it('serves a file larger than one read chunk', async () => {
    const bytes = new Uint8Array(200 * 1024).map((_, index) => index % 251)
    await writeFile(join(root, 'big.png'), bytes)
    const response = await get(urlFor(join(root, 'big.png')), bytes.length)
    expect(response.status).toBe(200)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
  })

  describe('answers the same 404 for every refusal', () => {
    async function expectRefused(response: Response): Promise<void> {
      expect(response.status).toBe(404)
      expect(response.headers.get('content-type')).toBeNull()
      expect((await response.arrayBuffer()).byteLength).toBe(0)
    }

    it('an unknown workspace', async () => {
      await writeFile(join(root, 'a.png'), PNG)
      await expectRefused(await get(urlFor(join(root, 'a.png'), 'nope')))
    })

    it('a malformed URL', async () => {
      await expectRefused(await get('stewardx-markdown://local/Ws-A1/a%E0%A4.png'))
    })

    it('a path outside the root', async () => {
      await writeFile(join(outside, 'secret.png'), PNG)
      await expectRefused(await get(urlFor(join(outside, 'secret.png'))))
    })

    it('a `..` that climbs out of the document folder', async () => {
      await writeFile(join(outside, 'secret.png'), PNG)
      const base = markdownBaseURL(ID, join(root, 'docs', 'README.md'))!
      const climb = '../'.repeat(root.split('/').length + 2) + outside.slice(1) + '/secret.png'
      await expectRefused(await get(new URL(climb, base).href))
    })

    it('an encoded `..` that climbs out', async () => {
      await writeFile(join(outside, 'secret.png'), PNG)
      const hops = '..%2F'.repeat(root.split('/').length + 2)
      const url = `${markdownBaseURL(ID, join(root, 'README.md'))}a%2F${hops}${outside.slice(1).replaceAll('/', '%2F')}%2Fsecret.png`
      await expectRefused(await get(url))
    })

    it('a sibling named like the root', async () => {
      const sibling = `${root}-backup`
      await mkdir(sibling)
      await writeFile(join(sibling, 'secret.png'), PNG)
      await expectRefused(await get(urlFor(join(sibling, 'secret.png'))))
    })

    it('a symlink inside the root pointing out', async () => {
      await writeFile(join(outside, 'secret.png'), PNG)
      await symlink(join(outside, 'secret.png'), join(root, 'link.png'))
      await expectRefused(await get(urlFor(join(root, 'link.png'))))
    })

    it('a file that is not an image', async () => {
      await writeFile(join(root, 'notes.txt'), 'hello')
      await expectRefused(await get(urlFor(join(root, 'notes.txt'))))
    })

    it('a directory, even one named like an image', async () => {
      await mkdir(join(root, 'folder.png'))
      await expectRefused(await get(urlFor(join(root, 'folder.png'))))
    })

    // Without a non-blocking open this hangs until a writer appears; the timeout makes that a failure.
    it('a FIFO named like an image', { timeout: 2000 }, async () => {
      execFileSync('mkfifo', [join(root, 'pipe.png')])
      await expectRefused(await get(urlFor(join(root, 'pipe.png'))))
    })

    it('a missing file', async () => {
      await expectRefused(await get(urlFor(join(root, 'missing.png'))))
    })

    it('a file over the cap', async () => {
      await writeFile(join(root, 'huge.png'), new Uint8Array(CAP + 1))
      await expectRefused(await get(urlFor(join(root, 'huge.png'))))
    })

    it('a file one byte over a cap that spans several reads', async () => {
      const cap = 200 * 1024
      await writeFile(join(root, 'huge.png'), new Uint8Array(cap + 1))
      await expectRefused(await get(urlFor(join(root, 'huge.png')), cap))
    })

    it('a root lookup that throws', async () => {
      await writeFile(join(root, 'a.png'), PNG)
      const failing = markdownResourceHandler(() => Promise.reject(new Error('config unreadable')), CAP)
      await expectRefused(await failing(new Request(urlFor(join(root, 'a.png')))))
    })
  })
})

describe('allowsFrameNavigation', () => {
  it.each([
    [false, 'about:srcdoc', true],
    [false, 'about:blank', true],
    [false, 'blob:file:///6f1c1a52-0000-4000-8000-000000000000', true],
    [false, 'blob:https://example.com/6f1c1a52-0000-4000-8000-000000000000', false],
    [false, 'blob:null/6f1c1a52-0000-4000-8000-000000000000', false],
    [false, 'blob:stewardx-markdown://local/6f1c1a52-0000-4000-8000-000000000000', false],
    [false, 'blob:file://evil/6f1c1a52-0000-4000-8000-000000000000', false],
    [false, 'https://example.com/', false],
    [false, 'http://example.com/', false],
    [false, 'file:///etc/hosts', false],
    [false, 'stewardx-markdown://local/Ws-A1/a.png', false],
    [false, 'about:srcdoc#x', false],
    [false, 'javascript:alert(1)', false],
    [false, 'data:text/html,hi', false],
    [false, '', false],
    [true, 'https://example.com/', true],
  ])('main frame %s, %s → %s', (isMainFrame, url, allowed) => {
    expect(allowsFrameNavigation(isMainFrame, url)).toBe(allowed)
  })
})

/** Source files under `root` that name `webRequest` outside a comment line, relative to `root`. */
function filesUsingWebRequest(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((name) => /\.[cm]?[jt]sx?$/.test(name))
    .filter((name) =>
      readFileSync(join(root, name), 'utf8')
        .split('\n')
        .some((line) => /\bwebRequest\b/.test(line) && !/^\s*(\/\/|\/\*|\*)/.test(line)),
    )
    .sort()
}

describe('allowsRequest', () => {
  it.each([
    ['subFrame', 'blob:file:///6f1c1a52-0000-4000-8000-000000000000', true],
    ['subFrame', 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html', true],
    ['subFrame', 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjaz/index.html', false],
    ['subFrame', 'chrome-extension://evil/mhjfbmdgcfjbbpaeojofohoefgiehjai/', false],
    ['subFrame', 'https://example.com/', false],
    ['subFrame', 'http://127.0.0.1:3000/', false],
    ['subFrame', 'file:///etc/hosts', false],
    ['subFrame', 'stewardx-markdown://local/Ws-A1/a.png', false],
    ['subFrame', 'blob:https://example.com/6f1c1a52-0000-4000-8000-000000000000', false],
    ['subFrame', 'blob:file://evil/6f1c1a52', false],
    ['subFrame', 'data:text/html,hi', false],
    ['subFrame', '', false],
    ['mainFrame', 'file:///app/out/renderer/index.html', true],
    ['image', 'stewardx-markdown://local/Ws-A1/a.png', true],
    ['image', 'https://example.com/badge.svg', true],
    ['script', 'file:///app/out/renderer/main.js', true],
  ])('%s %s → %s', (resourceType, url, allowed) => {
    expect(allowsRequest(resourceType, url)).toBe(allowed)
  })

  it('is the default session\'s only request listener, and the browser partition has none', () => {
    const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
    expect(filesUsingWebRequest(SRC)).toEqual(['main/main.ts'])
  })
})

describe('the preview scheme', () => {
  const MAIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'main')

  it('is handled on the default session and nowhere else', () => {
    const calls = readdirSync(MAIN)
      .filter((name) => name.endsWith('.ts'))
      .flatMap((name) =>
        readFileSync(join(MAIN, name), 'utf8')
          .split('\n')
          .filter((line) => /MARKDOWN_SCHEME|stewardx-markdown/.test(line) && /\.handle\(/.test(line))
          .map((line) => `${name}: ${line.trim()}`),
      )
    expect(calls).toEqual([
      'main.ts: session.defaultSession.protocol.handle(MARKDOWN_SCHEME, markdownResourceHandler(workspaceRoot))',
    ])
  })

  it('is not among the schemes the browser partition handles', () => {
    const schemes: string[] = []
    const fake: BrowserSession = {
      on: () => undefined,
      setPermissionRequestHandler: () => undefined,
      setPermissionCheckHandler: () => undefined,
      protocol: { handle: (scheme) => void schemes.push(scheme) },
    }
    guardBrowserSession(fake)
    expect(schemes).toEqual(['file'])
  })
})

describe('previewLinkURL', () => {
  it.each([
    ['http://example.com/a', 'http://example.com/a'],
    ['https://example.com/a?b#c', 'https://example.com/a?b#c'],
    ['HTTPS://Example.com', 'https://example.com/'],
    ['mailto:me@example.com', 'mailto:me@example.com'],
    ['file:///etc/hosts', null],
    ['javascript:alert(1)', null],
    ['data:text/html,x', null],
    ['blob:file:///x', null],
    ['stewardx-markdown://local/w/a.png', null],
    ['ftp://example.com', null],
    ['about:blank', null],
    ['', null],
    ['not a url', null],
    [42, null],
    [null, null],
  ])('%s → %s', (url, expected) => {
    expect(previewLinkURL(url)).toBe(expected)
  })
})
