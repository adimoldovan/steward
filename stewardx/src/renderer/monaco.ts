import * as monaco from 'monaco-editor/editor/editor.api.js'
// The API entry point carries no editor contributions; `editor.main.js` carries all of them plus
// every bundled language, which is several megabytes Steward has no use for. These two are imported
// by hand because they are what Steward had to give up: folding, and the matching-bracket highlight
// (see the root README, and survey-viewer §6.1 and §6.2). Neither is a default of `editor.api.js`.
import 'monaco-editor/editor/contrib/folding/browser/folding.js'
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js'
// Monarch grammars for the languages the package already ships. This is colouring on the main
// thread, not a language service — the TypeScript, JSON, CSS and HTML *workers* stay out (T3-R4).
// A model named by `bufferURI` (a `file:` URI over the path) picks its grammar off the file
// extension in that URI's path component.
import 'monaco-editor/basic-languages/monaco.contribution.js'

// Steward runs no language service, so the language workers (TypeScript, JSON, CSS, HTML) would
// answer nothing and cost about a megabyte each; every label gets the core editor worker instead.
// The URL is relative to this bundle, which esbuild puts beside `editor.worker.js` in out/renderer.
globalThis.MonacoEnvironment = {
  getWorker: () => new Worker(new URL('./editor.worker.js', import.meta.url), { type: 'module' }),
}

export { monaco }
