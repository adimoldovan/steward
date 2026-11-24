import * as esbuild from 'esbuild'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs'

const watch = process.argv.includes('--watch')
const common = { bundle: true, sourcemap: true, logLevel: 'info' }
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
// A tree without git (a ZIP download) still builds; only the label loses its number.
let commits = '?'
try {
  commits = execFileSync('git', ['rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
} catch {}
const build = JSON.stringify(`${version} (${commits})`)
// The node bundles are CJS, where `import.meta` is empty. `__filename` is the CJS equivalent, and
// substituting it keeps `createRequire(import.meta.url)` working in both the bundle and Vitest.
const node = { platform: 'node', format: 'cjs', external: ['electron', 'node-pty'], define: { 'import.meta.url': '__filename' } }

const builds = [
  { ...common, ...node, entryPoints: ['src/main/main.ts'], outfile: 'out/main/main.cjs' },
  { ...common, ...node, entryPoints: ['src/preload/preload.ts'], outfile: 'out/preload/preload.cjs' },
  // The `steward` command line tool. The app copies it into the tasks folder at launch.
  { ...common, ...node, entryPoints: ['src/cli/steward.ts'], outfile: 'out/cli/steward.cjs', sourcemap: false, banner: { js: '#!/usr/bin/env node' } },
  // Minified: this is the bundle Monaco is in, and it is more than half again as large unminified.
  { ...common, entryPoints: ['src/renderer/main.ts'], outfile: 'out/renderer/main.js', platform: 'browser', format: 'esm', minify: true, define: { STEWARD_BUILD: build }, loader: { '.ttf': 'file' }, assetNames: '[name]' },
  { ...common, entryPoints: ['monaco-editor/editor/editor.worker.js'], outfile: 'out/renderer/editor.worker.js', platform: 'browser', format: 'esm' },
  // A build rather than a one-off copy, so `--watch` picks up an edit to the page. Copied outright
  // before the loop as well: `watch.sh` waits on the bundles, not on this, and Electron needs the
  // page to exist by the time the window opens.
  { ...common, entryPoints: ['src/renderer/index.html'], outfile: 'out/renderer/index.html', loader: { '.html': 'copy' } },
]

mkdirSync('out/renderer', { recursive: true })
copyFileSync('src/renderer/index.html', 'out/renderer/index.html')

for (const config of builds) {
  if (watch) await (await esbuild.context(config)).watch()
  else await esbuild.build(config)
}
