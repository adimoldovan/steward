import { describe, expect, it } from 'vitest'
import { isMarkdown, markdownHTML } from '../../../src/shared/markdownHTML.ts'

describe('markdownHTML: GitHub-flavored syntax', () => {
  it('renders emphasis and headings', () => {
    expect(markdownHTML('# Title')).toContain('<h1 id="user-content-title">Title</h1>')
    expect(markdownHTML('*hi*')).toContain('<em>hi</em>')
  })

  it('renders tables', () => {
    const html = markdownHTML('| a | b |\n| - | - |\n| 1 | 2 |')
    expect(html).toContain('<table>')
    expect(html).toContain('<th>a</th>')
    expect(html).toContain('<td>1</td>')
  })

  it('renders strikethrough with a double tilde', () => {
    expect(markdownHTML('~~gone~~')).toContain('<s>gone</s>')
  })

  it('autolinks bare URLs', () => {
    expect(markdownHTML('see https://example.com now')).toContain('<a href="https://example.com">')
  })

  it('does not autolink a bare domain', () => {
    expect(markdownHTML('see example.com now')).not.toContain('<a')
  })

  it('renders footnotes', () => {
    expect(markdownHTML('text[^1]\n\n[^1]: note')).toContain('class="footnotes"')
  })

  it('carries the fenced code language', () => {
    expect(markdownHTML('```swift\nlet x = 1\n```')).toContain('<code class="language-swift">')
  })

  it('renders past an embedded NUL', () => {
    expect(markdownHTML('before\0\n\nafter')).toContain('after')
  })

  it('renders an empty document as an empty body', () => {
    expect(markdownHTML('')).toBe('')
  })
})

describe('markdownHTML: task lists', () => {
  const checked = '<input class="task-list-item-checkbox" checked="" disabled="" type="checkbox">'
  const unchecked = '<input class="task-list-item-checkbox" disabled="" type="checkbox">'

  it('renders checked and unchecked items as disabled checkboxes', () => {
    const html = markdownHTML('- [x] done\n- [ ] todo')
    expect(html).toContain('<ul class="contains-task-list">')
    expect(html).toContain(`<li class="task-list-item">${checked} done</li>`)
    expect(html).toContain(`<li class="task-list-item">${unchecked} todo</li>`)
  })

  it('checks an upper-case X', () => {
    expect(markdownHTML('- [X] done')).toContain(`<li class="task-list-item">${checked} done</li>`)
  })

  it('marks the list once however many items it has', () => {
    expect(markdownHTML('- [x] a\n- [ ] b\n- [x] c')).toContain('<ul class="contains-task-list">\n')
  })

  it('works in an ordered list and a loose list', () => {
    expect(markdownHTML('1. [x] a')).toContain(`<ol class="contains-task-list">\n<li class="task-list-item">${checked} a</li>`)
    expect(markdownHTML('- [ ] a\n\n  more\n- [x] b')).toContain(`<li class="task-list-item">\n<p>${unchecked} a</p>`)
  })

  it('leaves a marker that is not at the start of an item alone', () => {
    const html = markdownHTML('- done [x]\n\n[x] not in a list\n\n- [x]\n- [y] other')
    expect(html).not.toContain('checkbox')
    expect(html).not.toContain('task-list')
    expect(html).toContain('<li>done [x]</li>')
  })

  it('does not treat a second paragraph of an item as a task', () => {
    expect(markdownHTML('- a\n\n  [x] b')).not.toContain('checkbox')
  })

  it('does not treat a heading inside an item as a task', () => {
    expect(markdownHTML('- # [x] b')).not.toContain('checkbox')
  })
})

describe('markdownHTML: heading ids', () => {
  it('slugs like GitHub: lower-case, punctuation dropped except - and _, spaces to -', () => {
    expect(markdownHTML('## Hello, World! snake_case & kebab-case')).toContain(
      '<h2 id="user-content-hello-world-snake_case--kebab-case">',
    )
  })

  it('slugs the rendered text, not the markdown source', () => {
    expect(markdownHTML('# A *b* `c` [d](https://example.com)')).toContain('<h1 id="user-content-a-b-c-d">')
  })

  it('keeps non-ASCII letters', () => {
    expect(markdownHTML('# Über Café')).toContain('<h1 id="user-content-über-café">')
  })

  it('numbers duplicates, including one that collides with an earlier suffix', () => {
    const html = markdownHTML('# Title\n\n## Title\n\n# Title-1\n\n# Title')
    expect(html).toContain('<h1 id="user-content-title">')
    expect(html).toContain('<h2 id="user-content-title-1">')
    expect(html).toContain('<h1 id="user-content-title-1-1">')
    expect(html).toContain('<h1 id="user-content-title-2">')
  })

  it('slugs a numbered heading so its anchor matches GitHub\'s', () => {
    expect(markdownHTML('## 1. Same-directory relative')).toContain('<h2 id="user-content-1-same-directory-relative">')
  })

  it('gives a heading with no slug no id', () => {
    expect(markdownHTML('# !!!')).toContain('<h1>!!!</h1>')
  })

  it('cannot collide with a footnote id', () => {
    const html = markdownHTML('# fn1\n\ntext[^1]\n\n[^1]: note')
    expect(html).toContain('<h1 id="user-content-fn1">')
    expect(html.match(/id="fn1"/g)).toHaveLength(1)
  })

  it('starts counting afresh on each render', () => {
    markdownHTML('# Title')
    expect(markdownHTML('# Title')).toContain('<h1 id="user-content-title">')
  })
})

describe('markdownHTML: raw HTML', () => {
  it('passes harmless raw HTML through', () => {
    const html = markdownHTML('<details><summary>More</summary>\n\nbody\n\n</details>')
    expect(html).toContain('<details>')
    expect(html).toContain('<summary>More</summary>')
  })

  it('escapes dangerous tags, only at their opening <', () => {
    const html = markdownHTML('<script>alert(1)</script>')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script>alert(1)&lt;/script>')
  })

  it('escapes iframe and style tags', () => {
    expect(markdownHTML('<iframe src="x"></iframe>')).not.toContain('<iframe')
    expect(markdownHTML('<style>body{}</style>')).not.toContain('<style>')
  })

  const FILTERED = ['title', 'textarea', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'script', 'plaintext']
  const mixed = (name: string) => name.charAt(0).toUpperCase() + name.slice(1, -1) + name.slice(-1).toUpperCase()

  for (const name of FILTERED) {
    for (const spelling of [name, mixed(name)]) {
      it(`filters <${spelling}> as a block and inline, with every follower`, () => {
        for (const tag of [`<${spelling}>`, `<${spelling} a="1">`, `<${spelling}/>`, `</${spelling}>`, `</${spelling} >`]) {
          const escaped = `&lt;${tag.slice(1)}`
          expect(markdownHTML(tag), tag).toContain(escaped)
          expect(markdownHTML(tag), tag).not.toContain(tag)
          expect(markdownHTML(`a ${tag} b`), tag).toBe(`<p>a ${escaped} b</p>\n`)
        }
      })
    }
  }

  it('filters inside a block of other HTML', () => {
    expect(markdownHTML('<div><xmp>x</xmp></div>')).toBe('<div>&lt;xmp>x&lt;/xmp></div>')
  })

  it('filters after a tab or newline', () => {
    expect(markdownHTML('a <script\tx> b')).toContain('&lt;script\tx>')
    expect(markdownHTML('<script\nx>')).toContain('&lt;script\nx>')
  })

  // Stricter than GitHub: a browser ends the tag name at a form feed or a `/`, so both still build the element.
  for (const name of ['script', 'style', 'textarea', 'iframe']) {
    for (const follower of ['\f', '/x']) {
      const tag = `<${name}${follower}>`
      it(`filters ${JSON.stringify(tag)} in block and inline HTML`, () => {
        expect(markdownHTML(`<div>${tag}</div>`)).toBe(`<div>&lt;${tag.slice(1)}</div>`)
        expect(markdownHTML(`a ${tag} b`)).not.toContain(tag)
      })
    }
  }

  it('lets near-miss names through', () => {
    expect(markdownHTML('a <scripts> b')).toBe('<p>a <scripts> b</p>\n')
    expect(markdownHTML('a <titles>x</titles> b')).toBe('<p>a <titles>x</titles> b</p>\n')
    expect(markdownHTML('<div><scripty></div>')).toBe('<div><scripty></div>')
  })

  it('leaves code spans and fenced code escaped as ever', () => {
    expect(markdownHTML('`<script>`')).toBe('<p><code>&lt;script&gt;</code></p>\n')
    expect(markdownHTML('```\n<script>\n```')).toBe('<pre><code>&lt;script&gt;\n</code></pre>\n')
  })
})

describe('isMarkdown', () => {
  for (const extension of ['md', 'markdown', 'mdown', 'mkdn', 'mkd', 'mdwn', 'mdtxt', 'mdtext']) {
    it(`is true for .${extension}`, () => {
      expect(isMarkdown(`/Users/me/repo/notes.${extension}`)).toBe(true)
    })
  }

  it('ignores case', () => {
    expect(isMarkdown('/Users/me/repo/README.MD')).toBe(true)
  })

  it('is false for other files', () => {
    expect(isMarkdown('/Users/me/repo/main.ts')).toBe(false)
    expect(isMarkdown('/Users/me/repo/notes.txt')).toBe(false)
    expect(isMarkdown('/Users/me/repo/md')).toBe(false)
    expect(isMarkdown('/Users/me/notes.md/main.ts')).toBe(false)
    expect(isMarkdown('/Users/me/repo/.md')).toBe(false)
  })
})
