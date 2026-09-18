import { describe, expect, it } from 'vitest'
import { linkPasteReplacement, linkURL, markdownLink, type LinkPaste } from '../../../src/shared/markdownLinkPaste.ts'

describe('linkURL', () => {
  it('takes a URL with an allowed scheme as it is', () => {
    expect(linkURL('https://example.com')).toBe('https://example.com')
    expect(linkURL('http://example.com/a?b=c#d')).toBe('http://example.com/a?b=c#d')
    expect(linkURL('ftp://host/file')).toBe('ftp://host/file')
    expect(linkURL('FTPS://host/file')).toBe('FTPS://host/file')
  })

  it('makes a bare www host absolute, keeping its case', () => {
    expect(linkURL('www.example.com')).toBe('https://www.example.com')
    expect(linkURL('WWW.Example.com/path')).toBe('https://WWW.Example.com/path')
  })

  it('refuses a scheme outside the allowed set', () => {
    expect(linkURL('javascript://alert(1)')).toBeNull()
    expect(linkURL('data://text/html,x')).toBeNull()
  })

  it('accepts a file URL', () => {
    expect(linkURL('file:///Users/x/a.md')).toBe('file:///Users/x/a.md')
  })

  it('trims surrounding whitespace', () => {
    expect(linkURL('  https://example.com\n')).toBe('https://example.com')
  })

  it('refuses a clipboard that is not a URL', () => {
    for (const text of ['', '   ', 'just some text', 'example.com', 'www', 'www.', 'www.localhost', 'mailto:me@example.com']) {
      expect(linkURL(text), text).toBeNull()
    }
  })

  it('refuses text that only contains a URL', () => {
    expect(linkURL('see https://example.com now')).toBeNull()
    expect(linkURL('https://example.com\nhttps://two.com')).toBeNull()
  })
})

describe('markdownLink', () => {
  it('builds a link', () => {
    expect(markdownLink('Example', 'https://example.com')).toBe('[Example](https://example.com)')
  })

  it('escapes brackets in the label', () => {
    expect(markdownLink('a [b] c', 'https://x.com')).toBe('[a \\[b\\] c](https://x.com)')
  })

  it('escapes a backslash before the brackets', () => {
    expect(markdownLink('path\\', 'https://x.com')).toBe('[path\\\\](https://x.com)')
  })

  it('puts a destination with parentheses in angle brackets', () => {
    expect(markdownLink('wiki', 'https://en.wikipedia.org/wiki/Foo_(bar)')).toBe('[wiki](<https://en.wikipedia.org/wiki/Foo_(bar)>)')
  })
})

describe('linkPasteReplacement', () => {
  const TEXT = 'intro\nclick here to go\nend'
  const at = (word: string, text = TEXT): { start: number; end: number } => {
    const start = text.indexOf(word)
    return { start, end: start + word.length }
  }
  const paste = (overrides: Partial<LinkPaste> = {}): string | null =>
    linkPasteReplacement({ path: '/repo/README.md', text: TEXT, ...at('click here'), clipboard: 'https://example.com', ...overrides })

  it('wraps the selection in a link to the clipboard URL', () => {
    expect(paste()).toBe('[click here](https://example.com)')
  })

  it('pastes normally outside a markdown file', () => {
    expect(paste({ path: '/repo/notes.txt' })).toBeNull()
    expect(paste({ path: '/repo/NOTES.MARKDOWN' })).toBe('[click here](https://example.com)')
  })

  it('pastes normally with nothing selected', () => {
    const { start } = at('click here')
    expect(paste({ start, end: start })).toBeNull()
  })

  it('pastes normally when the clipboard is not a URL', () => {
    expect(paste({ clipboard: 'not a url' })).toBeNull()
  })

  it('pastes normally over a selection that crosses a line', () => {
    for (const text of ['line one\nline two', 'line one\r\nline two', 'line one\u2028line two', 'line one\u0085line two']) {
      expect(paste({ text, start: 0, end: text.length }), JSON.stringify(text)).toBeNull()
    }
  })

  it('makes a www clipboard an https destination', () => {
    expect(paste({ clipboard: 'www.example.com' })).toBe('[click here](https://www.example.com)')
  })

  it('pastes normally over a selection that touches an existing link or autolink', () => {
    const text = 'see [the docs](https://a.example) and ![logo](logo.png) or <https://b.example> ok'
    for (const word of ['the docs', 'docs](https', 'see [the', 'logo', '<https://b', 'b.example']) {
      expect(paste({ text, ...at(word, text) }), word).toBeNull()
    }
    expect(paste({ text, ...at('see', text) })).toBe('[see](https://example.com)')
    expect(paste({ text, ...at('see ', text) }), 'ends where a link starts').toBe('[see ](https://example.com)')
    expect(paste({ text, ...at(' ok', text) })).toBe('[ ok](https://example.com)')
  })

  it('ignores links on other lines', () => {
    const text = '[a](https://a.example)\nplain words\n[b](https://b.example)'
    expect(paste({ text, ...at('plain words', text) })).toBe('[plain words](https://example.com)')
  })
})
