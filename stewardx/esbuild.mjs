import * as esbuild from 'esbuild'
import { copyFileSync, mkdirSync } from 'node:fs'

const watch = process.argv.includes('--watch')
const common = { bundle: true, sourcemap: true, logLevel: 'info' }
// The node bundles are CJS, where `import.meta` is empty. `__filename` is the CJS equivalent, and
// substituting it keeps `createRequire(import.meta.url)` working in both the bundle and Vitest.
const node = { platform: 'node', format: 'cjs', external: ['electron', 'node-pty'], define: { 'import.meta.url': '__filename' } }

const builds = [
  { ...common, ...node, entryPoints: ['src/main/main.ts'], outfile: 'out/main/main.cjs' },
  { ...common, ...node, entryPoints: ['src/preload/preload.ts'], outfile: 'out/preload/preload.cjs' },
  // Minified: this is the bundle Monaco is in, and it is more than half again as large unminified.
  { ...common, entryPoints: ['src/renderer/main.ts'], outfile: 'out/renderer/main.js', platform: 'browser', format: 'esm', minify: true, loader: { '.ttf': 'file' }, assetNames: '[name]' },
  { ...common, entryPoints: ['monaco-editor/editor/editor.worker.js'], outfile: 'out/renderer/editor.worker.js', platform: 'browser', format: 'esm' },
]

mkdirSync('out/renderer', { recursive: true })
copyFileSync('src/renderer/index.html', 'out/renderer/index.html')

for (const config of builds) {
  if (watch) await (await esbuild.context(config)).watch()
  else await esbuild.build(config)
}
