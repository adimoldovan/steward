// Proves Monaco runs under the app's own renderer conditions — a file:// origin, sandbox: true and
// the page's CSP — and that its worker, folding and horizontal scrolling all work there. The window
// it needs is never shown. Run with: npm run verify:monaco
import { app, BrowserWindow } from 'electron'
import * as esbuild from 'esbuild'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

app.dock?.hide()

// The harness has to sit beside the app's own page: MonacoEnvironment resolves the worker relative
// to its own bundle, so anywhere else would test a path the app never takes.
const PAGE = 'out/renderer/verify-monaco.html'
const BUNDLE = 'out/renderer/verify-monaco.js'

// Monaco's own admission that it gave up on the worker and is answering on the main thread instead.
// It logs this and carries on returning correct answers, so no check would notice on its own.
const FALLBACK = 'Falling back to loading web worker code in main thread'

function pageCSP() {
  const html = readFileSync('src/renderer/index.html', 'utf8')
  const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1]
  // Lifted rather than repeated, so widening the app's policy widens what this proves, and losing
  // it fails here instead of quietly checking Monaco against no policy at all.
  if (csp === undefined) throw new Error('no Content-Security-Policy meta tag in src/renderer/index.html')
  return csp
}

function build() {
  esbuild.buildSync({
    stdin: {
      contents: "import { monacoChecks } from './monaco-checks.ts'\nwindow.monacoChecks = monacoChecks\n",
      resolveDir: 'scripts',
      loader: 'js',
    },
    outfile: BUNDLE,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    logLevel: 'warning',
  })
  writeFileSync(
    PAGE,
    `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${pageCSP()}" />
    <link rel="stylesheet" href="./verify-monaco.css" />
  </head>
  <body><script type="module" src="./verify-monaco.js"></script></body>
</html>
`,
  )
}

function open() {
  const window = new BrowserWindow({
    width: 1200,
    height: 900,
    show: false,
    // A window that is never shown is a background page, and Chromium stops its animation frames.
    // Monaco renders on one, so its layout would never settle and the folding check would time out.
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  })
  const complaints = []
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error' || event.level === 'warning') complaints.push(event.message)
  })
  return { window, complaints }
}

app
  .whenReady()
  .then(async () => {
    build()
    const { window, complaints } = open()
    await window.loadFile(resolve(PAGE))
    try {
      const names = await window.webContents.executeJavaScript('Object.keys(window.monacoChecks)')
      for (const name of names) {
        const detail = await window.webContents.executeJavaScript(`window.monacoChecks[${JSON.stringify(name)}]()`)
        const fallback = complaints.find((complaint) => complaint.includes(FALLBACK))
        if (fallback !== undefined) throw new Error(`Monaco answered on the main thread: ${fallback}`)
        console.log(`verify:monaco ok — ${name}: ${detail}`)
      }
    } catch (error) {
      // A blocked worker or stylesheet shows up as a console complaint and nothing else, so the
      // page's own account of what went wrong is worth more than the failed check alone.
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(complaints.length === 0 ? message : `${message}\n  page said: ${complaints.join('\n  page said: ')}`)
    }
    // Passing checks are not proof of a quiet page: a CSP violation or a missing file that no
    // assertion happens to depend on would otherwise leave no trace of itself anywhere.
    for (const complaint of complaints) console.log(`verify:monaco note — page said: ${complaint}`)
    app.exit(0)
  })
  .catch((error) => {
    console.log(`verify:monaco FAILED — ${error instanceof Error ? error.message : String(error)}`)
    app.exit(1)
  })
