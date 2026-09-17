import MarkdownIt, { type StateCore, type Token } from 'markdown-it'
import footnote from 'markdown-it-footnote'
import { displayName } from './filePath.ts'
import { extensionOf } from './fileTree.ts'

/** Monaco's markdown language extensions, so the preview is offered exactly where Monaco colours markdown. */
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdown', 'mkdn', 'mkd', 'mdwn', 'mdtxt', 'mdtext'])

export function isMarkdown(path: string): boolean {
  return MARKDOWN_EXTENSIONS.has(extensionOf(displayName(path)))
}

/**
 * GitHub's tagfilter names: only the `<` of these nine tags is escaped, so no tag forms and the rest is inert text.
 * The name ends where the browser's tokenizer ends it (whitespace including `\f`, `/` or `>`), not where cmark does:
 * cmark lets `<script\f>` and `<script/x>` through, and a browser builds both. `<scripty>` is left alone.
 */
const TAG_FILTER =
  /<(?=\/?(?:title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)[\t\n\f\r \/>])/gi

const TASK_MARKER = /^\[([ xX])\](?=[ \t])/

const md = new MarkdownIt({ html: true, linkify: true })
md.linkify.set({ fuzzyLink: false })
md.use(footnote)

// Raw HTML is on so a README's `<details>` works; the filter is what keeps `<script>` from being a tag.
for (const rule of ['html_block', 'html_inline'] as const) {
  const base = md.renderer.rules[rule]!
  md.renderer.rules[rule] = (tokens, idx, options, env, self) =>
    base(tokens, idx, options, env, self).replace(TAG_FILTER, '&lt;')
}

md.core.ruler.push('task_lists', (state: StateCore) => {
  const tokens = state.tokens
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i]!
    if (inline.type !== 'inline' || tokens[i - 1]!.type !== 'paragraph_open') continue
    const item = tokens[i - 2]!
    if (item.type !== 'list_item_open') continue
    const first = inline.children?.[0]
    const match = first?.type === 'text' ? TASK_MARKER.exec(first.content) : null
    if (!first || !match) continue

    first.content = first.content.slice(match[0].length)
    const checkbox = new state.Token('html_inline', '', 0)
    checkbox.content = `<input class="task-list-item-checkbox"${match[1] === ' ' ? '' : ' checked=""'} disabled="" type="checkbox">`
    inline.children!.unshift(checkbox)
    item.attrJoin('class', 'task-list-item')
    const list = listOpening(tokens, i - 2)
    if (list && !list.attrGet('class')) list.attrSet('class', 'contains-task-list')
  }
})

function listOpening(tokens: Token[], itemIndex: number): Token | undefined {
  const level = tokens[itemIndex]!.level - 1
  for (let i = itemIndex - 1; i >= 0; i--) {
    const token = tokens[i]!
    if (token.level === level && (token.type === 'bullet_list_open' || token.type === 'ordered_list_open')) return token
  }
  return undefined
}

md.core.ruler.push('heading_ids', (state: StateCore) => {
  const seen = new Map<string, number>()
  const tokens = state.tokens
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i]!.type !== 'heading_open') continue
    const text = (tokens[i + 1]!.children ?? [])
      .filter((child) => child.type === 'text' || child.type === 'code_inline')
      .map((child) => child.content)
      .join('')
    const base = slug(text)
    if (!base) continue
    let id = base
    while (seen.has(id)) {
      const n = seen.get(base)! + 1
      seen.set(base, n)
      id = `${base}-${n}`
    }
    seen.set(id, 0)
    // As on GitHub: a document cannot name an id the page's own code or the footnotes (`fn1`) use.
    tokens[i]!.attrSet('id', `user-content-${id}`)
  }
})

/** GitHub's heading slug: lower-case, punctuation dropped except `-` and `_`, each space a `-`. */
function slug(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replace(/ /g, '-')
}

export function markdownHTML(source: string): string {
  return md.render(source)
}
