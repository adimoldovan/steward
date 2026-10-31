import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()`: the latter holds only while Vitest is
// launched from `steward/`.
const here = dirname(fileURLToPath(import.meta.url))
const rendererDir = join(here, '..', '..', '..', 'src', 'renderer')

/**
 * Every other CSS test in this suite reads its stylesheet off disk, so all of them stay green for a
 * stylesheet nothing imports — and esbuild bundles only what the entry point reaches. That is how
 * `fileTree.css` and `viewer.css` were once written and shipped by nothing: the file tree and
 * the viewer would have rendered completely unstyled with 626 tests passing.
 */
describe('the renderer entry point', () => {
  it('imports every stylesheet in the renderer, so esbuild puts all of them in the bundle', () => {
    const entry = readFileSync(join(rendererDir, 'main.ts'), 'utf8')
    const imported = new Set([...entry.matchAll(/^import '\.\/([\w.-]+\.css)'$/gm)].map((match) => match[1]))
    const onDisk = readdirSync(rendererDir).filter((name) => name.endsWith('.css'))

    expect(onDisk.length).toBeGreaterThan(0)
    expect([...onDisk].sort()).toEqual([...imported].sort())
  })
})

/**
 * A `var()` on a custom property nothing defines is invalid at computed-value time: the whole
 * declaration is dropped, silently. `.panel-button` shipped `background: var(--vscode-button-
 * secondaryBackground)` against a token that was never in `:root`, so every Cancel button in the
 * app drew with no fill at all — and no test, and no console warning, said a word. A token used
 * with no fallback must be defined somewhere in the renderer's own stylesheets.
 */
describe('the renderer stylesheets', () => {
  it('define every custom property they use without a fallback', () => {
    const all = readdirSync(rendererDir)
      .filter((name) => name.endsWith('.css'))
      .map((name) => ({ name, css: readFileSync(join(rendererDir, name), 'utf8') }))

    const defined = new Set(all.flatMap(({ css }) => [...css.matchAll(/^\s*(--[\w-]+)\s*:/gm)].map((m) => m[1]!)))
    const undefinedUses = all.flatMap(({ name, css }) =>
      [...css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)]
        .map((match) => match[1]!)
        .filter((token) => !defined.has(token))
        .map((token) => `${name}: ${token}`),
    )

    expect(defined.size).toBeGreaterThan(0)
    expect([...new Set(undefinedUses)].sort()).toEqual([])
  })
})

/**
 * The palette is one file. Before it was, a green checkmark and a blue "behind" badge were hex
 * codes buried three stylesheets apart, so retinting the app meant finding them — and two of them
 * carried a comment saying no token existed, which was true only because nobody had added one.
 */
describe('the renderer palette', () => {
  it('writes no literal colour outside theme.css', () => {
    // Hex and `rgb()`, plus a bare word where a colour goes — `color: rebeccapurple` is as much a
    // literal as `#663399`, and a keyword the cascade needs (`inherit`, `currentColor`) is not.
    const keywords = /^(inherit|currentcolor|transparent|none|unset|initial|revert|auto)$/i
    const literal =
      /#[0-9a-fA-F]{3,8}\b|\brgba?\(|(?:^|[;{])\s*(?:color|background|background-color|border-color|fill|stroke)\s*:\s*([a-zA-Z]+)\s*[;}]/g
    const offenders = readdirSync(rendererDir)
      .filter((name) => name.endsWith('.css') && name !== 'theme.css')
      .flatMap((name) => {
        const css = readFileSync(join(rendererDir, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
        return [...css.matchAll(literal)]
          .filter((match) => match[1] === undefined || !keywords.test(match[1]))
          .map((match) => `${name}: ${match[0].trim()}`)
      })

    expect([...new Set(offenders)].sort()).toEqual([])
  })
})

/**
 * The three consumers that cannot use `var()` — xterm, Monaco and the markdown preview's frame —
 * name their tokens as string literals and read them back through `themeValue`, which answers
 * `undefined` for a name nothing defines. Each one then falls back to its own default: xterm to its
 * built-in palette, Monaco to `vs-dark`. A typo therefore costs a colour and reports nothing.
 */
describe('the tokens read back from TypeScript', () => {
  /** Set on an element at runtime by `sidebarResizer.ts`, so `theme.css` never declares it. */
  const setAtRuntime = new Set(['--sidebar-width'])

  it('are all defined in theme.css', () => {
    const theme = readFileSync(join(rendererDir, 'theme.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const defined = new Set([...theme.matchAll(/^\s*(--[\w-]+):/gm)].map((match) => match[1]!))

    const used = readdirSync(rendererDir)
      .filter((name) => name.endsWith('.ts'))
      .flatMap((name) => {
        const source = readFileSync(join(rendererDir, name), 'utf8')
        return [...source.matchAll(/'(--[\w-]+)'/g)].map((match) => `${name}: ${match[1]!}`)
      })

    expect(used.length).toBeGreaterThan(20)
    const undefinedTokens = used.filter((entry) => {
      const token = entry.slice(entry.indexOf('--'))
      return !defined.has(token) && !setAtRuntime.has(token)
    })
    expect([...new Set(undefinedTokens)].sort()).toEqual([])
  })
})
