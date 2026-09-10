import * as monaco from 'monaco-editor/editor/editor.api.js'
// The API entry point carries no editor contributions; `editor.main.js` carries all of them plus
// every bundled language, which is several megabytes Steward has no use for. Folding is imported by
// hand because it is the one Steward had to give up (see the root README).
import 'monaco-editor/editor/contrib/folding/browser/folding.js'

// Steward runs no language service, so the language workers (TypeScript, JSON, CSS, HTML) would
// answer nothing and cost about a megabyte each; every label gets the core editor worker instead.
// The URL is relative to this bundle, which esbuild puts beside `editor.worker.js` in out/renderer.
globalThis.MonacoEnvironment = {
  getWorker: () => new Worker(new URL('./editor.worker.js', import.meta.url), { type: 'module' }),
}

export { monaco }
