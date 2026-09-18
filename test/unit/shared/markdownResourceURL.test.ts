import { describe, expect, it } from 'vitest'
import { markdownBaseURL, markdownResourceURL, parseMarkdownResourceURL } from '../../../src/shared/markdownResourceURL.ts'

const ID = 'Ws-A1'

describe('markdownResourceURL', () => {
  it('carries the workspace id and the file path under the scheme', () => {
    expect(markdownResourceURL(ID, '/Users/me/repo/a.png')).toBe('stewardx-markdown://local/Ws-A1/Users/me/repo/a.png')
  })

  it('refuses a relative path', () => {
    expect(markdownResourceURL(ID, 'a.png')).toBeNull()
  })

  it.each([
    '/Users/me/my repo/a b.png',
    '/Users/me/repo/#hash.png',
    '/Users/me/repo/what?.png',
    '/Users/me/repo/100%.png',
    '/Users/me/répo/画像.png',
    '/Users/me/repo/a%2F..%2Fb.png',
  ])('round-trips %s', (path) => {
    const url = markdownResourceURL(ID, path)
    expect(url).not.toBeNull()
    expect(parseMarkdownResourceURL(url!)).toEqual({ workspaceID: ID, path })
    // What a page hands back is the URL after the browser parsed it.
    expect(parseMarkdownResourceURL(new URL(url!).href)).toEqual({ workspaceID: ID, path })
  })

  it('keeps an id with upper-case letters and reserved characters', () => {
    const url = markdownResourceURL('Ab/C D', '/x/a.png')!
    expect(parseMarkdownResourceURL(url)).toEqual({ workspaceID: 'Ab/C D', path: '/x/a.png' })
  })

  it('standardises `..` out of the path it is given', () => {
    expect(markdownResourceURL(ID, '/Users/me/repo/docs/../a.png')).toBe(
      'stewardx-markdown://local/Ws-A1/Users/me/repo/a.png',
    )
  })
})

describe('markdownBaseURL', () => {
  it('is the document folder with a trailing slash', () => {
    expect(markdownBaseURL(ID, '/Users/me/repo/README.md')).toBe('stewardx-markdown://local/Ws-A1/Users/me/repo/')
  })

  it('has one trailing slash for a document at the filesystem root', () => {
    expect(markdownBaseURL(ID, '/README.md')).toBe('stewardx-markdown://local/Ws-A1/')
  })

  it('resolves a relative src inside the folder, through the parser', () => {
    const base = markdownBaseURL(ID, '/Users/me/my repo/docs/README.md')!
    expect(parseMarkdownResourceURL(new URL('images/a b.png', base).href)).toEqual({
      workspaceID: ID,
      path: '/Users/me/my repo/docs/images/a b.png',
    })
    expect(parseMarkdownResourceURL(new URL('../a.png', base).href)).toEqual({
      workspaceID: ID,
      path: '/Users/me/my repo/a.png',
    })
  })

  it('lets `..` climb to an absolute path outside, for containment to refuse', () => {
    const base = markdownBaseURL(ID, '/Users/me/repo/docs/README.md')!
    expect(parseMarkdownResourceURL(new URL('../../../../etc/passwd', base).href)).toEqual({
      workspaceID: ID,
      path: '/etc/passwd',
    })
  })

  it('decodes an encoded `..` before normalising it', () => {
    const base = markdownBaseURL(ID, '/Users/me/repo/docs/README.md')!
    const url = new URL('a%2F..%2F..%2F..%2Fsecret.png', base).href
    expect(url).toContain('%2F')
    expect(parseMarkdownResourceURL(url)).toEqual({ workspaceID: ID, path: '/Users/me/secret.png' })
  })
})

describe('parseMarkdownResourceURL', () => {
  it.each([
    ['another scheme', 'https://example.com/Ws-A1/a.png'],
    ['another scheme on the same host', 'https://local/Ws-A1/a.png'],
    ['a relative URL', 'stewardx-markdown:a.png'],
    ['another host', 'stewardx-markdown://remote/Ws-A1/a.png'],
    ['no path after the id', 'stewardx-markdown://local/Ws-A1'],
    ['an empty path', 'stewardx-markdown://local/Ws-A1/'],
    ['a path that climbs to nothing', 'stewardx-markdown://local/Ws-A1/..'],
    ['an empty id', 'stewardx-markdown://local//a.png'],
    ['a NUL in the path', 'stewardx-markdown://local/Ws-A1/a%00.png'],
    ['a NUL in the id', 'stewardx-markdown://local/W%00s/a.png'],
    ['malformed percent-encoding', 'stewardx-markdown://local/Ws-A1/a%E0%A4.png'],
    ['not a URL', 'not a url'],
  ])('refuses %s', (_label, url) => {
    expect(parseMarkdownResourceURL(url)).toBeNull()
  })
})
