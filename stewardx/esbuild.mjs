import * as esbuild from 'esbuild'
import { copyFileSync, mkdirSync } from 'node:fs'

const watch = process.argv.includes('--watch')
const common = { bundle: true, sourcemap: true, logLevel: 'info' }

const builds = [
  { ...common, entryPoints: ['src/main/main.ts'], outfile: 'out/main/main.cjs', platform: 'node', format: 'cjs', external: ['electron', 'node-pty'] },
  { ...common, entryPoints: ['src/preload/preload.ts'], outfile: 'out/preload/preload.cjs', platform: 'node', format: 'cjs', external: ['electron', 'node-pty'] },
  { ...common, entryPoints: ['src/renderer/main.ts'], outfile: 'out/renderer/main.js', platform: 'browser', format: 'esm', loader: { '.ttf': 'file' }, assetNames: '[name]' },
]

mkdirSync('out/renderer', { recursive: true })
copyFileSync('src/renderer/index.html', 'out/renderer/index.html')

for (const config of builds) {
  if (watch) await (await esbuild.context(config)).watch()
  else await esbuild.build(config)
}
