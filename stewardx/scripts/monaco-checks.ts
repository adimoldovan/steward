// The browser half of `npm run verify:monaco`: it is bundled into out/renderer beside the app's own
// page, so the worker URL and the CSP it runs under are the ones the app will use. The Electron half
// (verify-monaco.mjs) loads it and calls `runMonacoChecks`.
import { monaco } from '../src/renderer/monaco.ts'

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

// Steward had to turn folding off; this is the assertion that StewardX did not inherit that.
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

// Run in order: the worker check has to wrap `getWorker` before anything else builds an editor.
export const monacoChecks: Record<string, () => Promise<string>> = {
  worker: workerAnswers,
  'round trip': roundTrip,
  folding: folds,
  'word wrap off': scrollsSideways,
}
