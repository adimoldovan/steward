import * as monaco from 'monaco-editor/editor/editor.api.js'
import { themeValue } from './dom.ts'
// The API entry point carries no editor contributions; `editor.main.js` carries all of them plus
// every bundled language, which is several megabytes. Folding, the matching-bracket highlight and
// find/replace are imported by hand; none is a default of `editor.api.js`.
import 'monaco-editor/editor/contrib/folding/browser/folding.js'
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js'
import 'monaco-editor/editor/contrib/find/browser/findController.js'
// Monarch grammars for the languages the package already ships. This is colouring on the main
// thread, not a language service — the TypeScript, JSON, CSS and HTML *workers* stay out.
// A model named by `bufferURI` (a `file:` URI over the path) picks its grammar off the file
// extension in that URI's path component.
import 'monaco-editor/basic-languages/monaco.contribution.js'

// `basic-languages` carries no JSON grammar, so a `.json` file coloured as plain text. The
// package's real JSON support, `languages/features/json/register.js`, drags in the whole of
// `editor.main`'s contributions — over a megabyte minified, the weight the imports above exist to
// avoid. JSON is a subset of what the JavaScript grammar already here reads.
monaco.languages.register({ id: 'javascript', extensions: ['.json'] })

// No language service runs, so the language workers (TypeScript, JSON, CSS, HTML) would answer
// nothing and cost about a megabyte each; every label gets the core editor worker instead.
// The URL is relative to this bundle, which esbuild puts beside `editor.worker.js` in out/renderer.
globalThis.MonacoEnvironment = {
  getWorker: () => new Worker(new URL('./editor.worker.js', import.meta.url), { type: 'module' }),
}

/** The name `editorOptions` and `diffEditor.ts` both ask for. */
export const EDITOR_THEME = 'steward-dark'

/**
 * `vs-dark` over the app's own surfaces: its editor is a lighter grey than anything else in the
 * window, and the seam shows against the panes either side of it. The chrome is restated, and of
 * the syntax colours only keys and strings (`SYNTAX_RULES`); the rest are Monaco's.
 *
 * Deferred rather than run at import: `themeValue` reads the stylesheet, which is bundled
 * separately and need not have been applied when this module first evaluates.
 */
const EDITOR_COLORS: ReadonlyArray<readonly [string, string]> = [
  ['editor.background', '--bg'],
  ['editor.foreground', '--fg'],
  ['editor.selectionBackground', '--selection'],
  ['editor.lineHighlightBackground', '--bg-sidebar'],
  ['editorLineNumber.foreground', '--fg-muted'],
  ['editorLineNumber.activeForeground', '--fg'],
  ['editorCursor.foreground', '--accent'],
  ['editorWidget.background', '--bg-elevated'],
  ['editorWidget.border', '--border'],
  // `vs-dark` leaves `widget.border` unset in dark, so `editorWidget.border` alone leaves the find
  // widget unbordered.
  ['widget.border', '--border'],
  ['focusBorder', '--accent'],
  ['input.background', '--input-bg'],
  ['input.foreground', '--fg'],
  ['input.border', '--border'],
  ['inputOption.activeBorder', '--accent'],
  ['editor.findMatchBackground', '--selection'],
  ['editor.findMatchHighlightBackground', '--find-match'],
  ['editorGutter.background', '--bg'],
  ['diffEditor.insertedTextBackground', '--diff-inserted'],
  ['diffEditor.removedTextBackground', '--diff-removed'],
]

/** Monaco token scopes over theme tokens. A rule takes a colour without its `#`. */
const SYNTAX_RULES: ReadonlyArray<readonly [string, string]> = [
  ['key', '--syntax-key'],
  ['attribute.name', '--syntax-key'],
  ['string.key.json', '--syntax-key'],
  ['string', '--syntax-string'],
  ['string.value.json', '--syntax-string'],
]

let defined = false
export function ensureEditorTheme(): void {
  if (defined) return
  defined = true
  const colors: Record<string, string> = {}
  for (const [key, name] of EDITOR_COLORS) {
    // A token nothing defines is left out rather than passed on: Monaco rejects anything that is
    // not a literal colour, and `vs-dark`'s own value for the key is a better answer than a throw.
    const value = themeValue(name)
    if (value !== undefined) colors[key] = value
  }
  const rules = SYNTAX_RULES.flatMap(([token, name]) => {
    const value = themeValue(name)
    return value === undefined ? [] : [{ token, foreground: value.replace('#', '') }]
  })
  monaco.editor.defineTheme(EDITOR_THEME, { base: 'vs-dark', inherit: true, rules, colors })
}

export { monaco }
