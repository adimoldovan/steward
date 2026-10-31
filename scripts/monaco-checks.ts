// The browser half of `npm run verify:monaco`: it is bundled into out/renderer beside the app's own
// page, so the worker URL and the CSP it runs under are the ones the app will use. The Electron half
// (verify-monaco.mjs) loads it and runs every check named in `monacoChecks`.
import { monaco } from '../src/renderer/monaco.ts'
import { FileDocument } from '../src/renderer/documents.ts'
import { createMonacoBuffer, EditorView } from '../src/renderer/editor.ts'

const TIMEOUT_MS = 10_000
const FOLDABLE = ['function outer() {', '  one', '  two', '  three', '}', 'tail'].join('\n')
const LONG_LINE = 'x'.repeat(500)

function host(): HTMLElement {
  const el = document.createElement('div')
  el.style.cssText = 'width: 800px; height: 600px'
  document.body.append(el)
  return el
}

function editorOn(value: string): monaco.editor.IStandaloneCodeEditor {
  return monaco.editor.create(host(), { value, wordWrap: 'off', automaticLayout: false })
}

/** The lines the editor is not showing, which is where a fold puts them. */
function hiddenLines(editor: monaco.editor.IStandaloneCodeEditor, lineCount: number): number[] {
  const visible = editor.getVisibleRanges()
  const shown = (line: number) => visible.some((range) => range.startLineNumber <= line && line <= range.endLineNumber)
  return Array.from({ length: lineCount }, (_, index) => index + 1).filter((line) => !shown(line))
}

/** Monaco settles on its own schedulers rather than on any event worth listening for. */
async function settle<T>(complaint: string, attempt: () => T | undefined): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS
  for (;;) {
    const value = attempt()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`${complaint} (waited ${TIMEOUT_MS}ms)`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

// Diffing is the cheapest public API that has to cross into the editor worker, so a line change
// coming back is the worker answering rather than the worker merely having been constructed.
async function workerAnswers(): Promise<string> {
  const environment = globalThis.MonacoEnvironment
  const getWorker = environment?.getWorker
  if (environment === undefined || getWorker === undefined) throw new Error('MonacoEnvironment.getWorker was never set')
  // Monaco answers on the main thread instead when `getWorker` throws, so counting the workers it
  // builds is what separates "the worker ran" from "the fallback did". Counting after the call is
  // the whole point: a throw has to leave the count at zero.
  let built = 0
  environment.getWorker = (id, label) => {
    const worker = getWorker.call(environment, id, label)
    built += 1
    return worker
  }
  const diff = monaco.editor.createDiffEditor(host(), { automaticLayout: false })
  diff.setModel({
    original: monaco.editor.createModel('one\ntwo\nthree'),
    modified: monaco.editor.createModel('one\nTWO\nthree'),
  })
  const changes = await settle('the editor worker never returned a diff', () => diff.getLineChanges() ?? undefined)
  const changed = changes.map((change) => change.modifiedStartLineNumber).join(',')
  if (changed !== '2') throw new Error(`the worker diffed line ${changed || '(nothing)'}, expected line 2`)
  if (built === 0) throw new Error('the diff came back without Monaco ever building a worker')
  return `${built} worker built, and it diffed line ${changed}`
}

async function roundTrip(): Promise<string> {
  const editor = editorOn('')
  const text = 'first\nsecond\nthird'
  editor.setValue(text)
  const back = editor.getModel()?.getValue()
  if (back !== text) throw new Error(`setValue wrote ${JSON.stringify(text)}, getValue read ${JSON.stringify(back)}`)
  return `${text.split('\n').length} lines through setValue and back`
}

// The Swift app had to turn folding off; this is the assertion that Steward did not inherit that.
async function folds(): Promise<string> {
  const editor = editorOn(FOLDABLE)
  const lineCount = FOLDABLE.split('\n').length
  if (hiddenLines(editor, lineCount).length > 0) throw new Error('lines were hidden before anything was folded')
  const foldAll = editor.getAction('editor.foldAll')
  if (foldAll === null) throw new Error('there is no editor.foldAll action; the folding contribution is not loaded')
  await foldAll.run()
  const hidden = await settle('folding hid no line at all', () => {
    const lines = hiddenLines(editor, lineCount)
    return lines.length > 0 ? lines : undefined
  })
  if (hidden.join(',') !== '2,3,4') throw new Error(`folding hid lines ${hidden.join(',')}, expected 2,3,4`)
  return `folding hid lines ${hidden.join(',')} of ${lineCount}`
}

// Issue #69 as a number: with wrapping off, a line wider than the viewport has to be scrollable to.
// Monaco measures line widths on a scheduler of its own, a beat after the editor first renders.
async function scrollsSideways(): Promise<string> {
  const editor = editorOn(LONG_LINE)
  const { contentWidth } = editor.getLayoutInfo()
  const scrollWidth = await settle(
    `a ${LONG_LINE.length}-character line never scrolled past contentWidth ${contentWidth}`,
    () => {
      const width = editor.getScrollWidth()
      return width > contentWidth ? width : undefined
    },
  )
  return `${LONG_LINE.length} characters, scrollWidth ${scrollWidth} > contentWidth ${contentWidth}`
}

/** A loaded document, without the bridge a `DocumentStore` would read it through. */
function documentOn(path: string, text: string, scope = 'checks'): FileDocument {
  const document = new FileDocument(path, (p, t) => createMonacoBuffer(p, t, scope), () => {})
  document.applyLoad({ kind: 'text', text })
  return document
}

function paneOn(): EditorView {
  const view = new EditorView(false)
  view.el.style.cssText = 'width: 800px; height: 600px'
  document.body.append(view.el)
  return view
}

// The editor the app actually builds, rather than a bare `monaco.editor.create`: what matters is
// that the options in `editorOptions` reach Monaco, and above all that the three settings the Swift app
// had to turn off to stop its editor crashing are still on here.
async function configuration(): Promise<string> {
  const view = paneOn()
  view.show(documentOn('/config/a.ts', 'const x = 1\n'))
  const option = monaco.editor.EditorOption
  const folding = view.editor.getOption(option.folding)
  const ribbon = view.editor.getOption(option.showFoldingControls)
  const wrapping = view.editor.getOption(option.wordWrap)
  const fontSize = view.editor.getOption(option.fontSize)
  const lineHeight = view.editor.getOption(option.lineHeight)
  const minimap = view.editor.getOption(option.minimap)
  const tabSize = view.editor.getModel()?.getOptions().tabSize
  const complaints = [
    folding ? null : 'folding is off',
    ribbon === 'never' ? 'the folding ribbon is hidden' : null,
    wrapping === 'off' ? null : `word wrap is ${wrapping}, expected off`,
    fontSize === 12 ? null : `font size is ${fontSize}, expected 12`,
    // 1.2 is a multiple of the font size, not a pixel count: read back as a pixel count it must be
    // near 14, and never 1 (which is what Monaco would do with a value it did not treat as a ratio).
    lineHeight >= 13 && lineHeight <= 15 ? null : `line height is ${lineHeight}, expected about 14`,
    minimap.enabled ? 'the minimap is on' : null,
    tabSize === 4 ? null : `the tab size is ${String(tabSize)}, expected 4`,
  ].filter((complaint) => complaint !== null)
  if (complaints.length > 0) throw new Error(complaints.join('; '))
  view.dispose()
  return `folding on, wrap off, ${fontSize}px over ${lineHeight}px, tab ${String(tabSize)}`
}

// Survey §6.2: the Swift app turned the matching-bracket highlight off to stop a crash, and Steward ships
// it on. It lives in `contrib/bracketMatching`, which `editor.api.js` does not carry, so what has to
// be checked is that this contribution is loaded and working — not that some adjacent bracket
// feature answers, since depth colouring lives in the model and is on either way.
//
// It jumps between the pair rather than reading the highlight decoration: the highlight is only
// recomputed for an editor that holds the widget focus, which a window that is never shown cannot
// give it, while the jump runs the same `matchBracket` lookup with nothing else in the way.
async function bracketsMatch(): Promise<string> {
  const view = paneOn()
  view.show(documentOn('/brackets/a.ts', 'function f() {\n  return 1\n}\n'))
  if (view.editor.getContribution('editor.contrib.bracketMatchingController') === null) {
    throw new Error('the bracket-matching contribution is not loaded, so a caret on a brace matches nothing')
  }
  const jump = view.editor.getAction('editor.action.jumpToBracket')
  if (jump === null) throw new Error('there is no editor.action.jumpToBracket action')

  // Just after the opening brace on line 1; its partner is the closing one on line 3.
  view.editor.setPosition({ lineNumber: 1, column: 15 })
  await jump.run()
  const landed = view.editor.getPosition()
  if (landed?.lineNumber !== 3 || landed.column !== 1) {
    throw new Error(
      `the caret landed at ${String(landed?.lineNumber)}:${String(landed?.column)}, expected the partner brace at 3:1`,
    )
  }
  view.dispose()
  return 'the brace on line 1 matched its partner on line 3'
}

// Ruling T3-R8: one editor, re-pointed per file. The caret has to survive the round trip through
// another tab, which is the whole reason the editor is not rebuilt per file.
async function caretSurvivesATabSwitch(): Promise<string> {
  const view = paneOn()
  const a = documentOn('/caret/a.txt', 'one\ntwo\nthree\nfour\nfive')
  const b = documentOn('/caret/b.txt', 'elsewhere')

  view.show(a)
  view.editor.setPosition({ lineNumber: 4, column: 3 })
  view.show(b)
  if (view.editor.getModel()?.uri.path !== '/caret/b.txt') throw new Error('showing another document kept the first model')
  if (a.viewState === null) throw new Error('leaving the tab stashed no view state')

  view.show(a)
  const back = view.editor.getPosition()
  if (back?.lineNumber !== 4 || back.column !== 3) {
    throw new Error(`the caret came back at ${String(back?.lineNumber)}:${String(back?.column)}, expected 4:3`)
  }
  view.dispose()
  return `caret 4:3 survived a switch to ${b.path} and back`
}

// A tab opens before its file has been read, so the pane is shown a document with no buffer yet and
// told again when the load lands. Nothing else would ever attach that model.
async function aLateLoadReachesTheEditor(): Promise<string> {
  const view = paneOn()
  const document = new FileDocument('/late/a.txt', (p, t) => createMonacoBuffer(p, t, 'checks'), () => {})

  view.show(document)
  if (view.editor.getModel() !== null) throw new Error('a document that is still loading showed a model')

  document.applyLoad({ kind: 'text', text: 'loaded' })
  view.show(document)
  if (view.editor.getValue() !== 'loaded') throw new Error('the model the load created never reached the editor')
  view.dispose()
  return 'a load that landed after the tab opened reached the editor'
}

/**
 * Monaco refuses a second model on one URI, and the viewer keeps one document store per workspace,
 * so two workspaces with the same absolute path open have two live models for it. That is a normal
 * arrangement here: a plain worktree shares its parent's folder by design, and the Swift app's
 * `workspaces.json` is full of them. Unscoped, the second `createModel` threw inside the document's
 * load — an unhandled rejection, and a tab that spun for ever with nothing on screen to say why.
 *
 * It lives here as well as in the unit tests because the unit suite's own `FakeBuffer` has no URI
 * registry at all: a fix only a fake can see is not a fix for this.
 */
async function twoWorkspacesShareOneFile(): Promise<string> {
  const path = '/shared/notes.md'
  const a = createMonacoBuffer(path, 'from workspace a', 'ws-a')
  // The line that threw before the URI carried a scope.
  const b = createMonacoBuffer(path, 'from workspace b', 'ws-b')

  b.setValue('edited in b')
  if (a.getValue() !== 'from workspace a') {
    throw new Error(`the two workspaces share a buffer: a reads "${a.getValue()}" after b was edited`)
  }

  const models = monaco.editor.getModels().filter((model) => model.uri.path === path)
  if (models.length !== 2) throw new Error(`expected two models for ${path}, found ${String(models.length)}`)
  // The scope must not cost the language, which Monaco resolves from the file name in `uri.path`.
  const languages = models.map((model) => model.getLanguageId())
  if (languages.some((language) => language !== 'markdown')) {
    throw new Error(`the scoped URI lost the file name: languages were ${languages.join(', ')}`)
  }

  a.dispose()
  b.dispose()
  return `two independent markdown models for ${path}`
}

// Run in order: the worker check has to wrap `getWorker` before anything else builds an editor.
export const monacoChecks: Record<string, () => Promise<string>> = {
  worker: workerAnswers,
  'round trip': roundTrip,
  folding: folds,
  'word wrap off': scrollsSideways,
  'editor configuration': configuration,
  'per-tab caret': caretSurvivesATabSwitch,
  'late load': aLateLoadReachesTheEditor,
  'bracket matching': bracketsMatch,
  'two workspaces, one file': twoWorkspacesShareOneFile,
}
