// Proves node-pty was rebuilt against Electron's ABI, and that `writeBinary` still reaches the pty
// byte for byte. Neither check opens a window. Run with: npm run verify:pty
import { app } from 'electron'
import * as esbuild from 'esbuild'
import { createRequire } from 'node:module'

app.dock?.hide()

const MARKER = 'stewardx-pty-ok'
const TIMEOUT_MS = 5000
// An X10 mouse report for a click at column 96: `0x80` is what a utf-8 encode would turn into two
// bytes. node-pty types `write` as string-only and branches on `typeof data === 'string'` inside,
// so only a real pty can prove the Buffer branch survived a version bump.
const REPORT_BYTES = [0x1b, 0x5b, 0x4d, 0x20, 0x80, 0x2a]

// The pane's own spawn wrapper, compiled where node-pty resolves from, so this exercises
// `defaultSpawn(...).writeBinary` rather than a copy of it.
const OUT = 'out/verify/pty.cjs'
esbuild.buildSync({
  entryPoints: ['src/main/pty.ts'],
  outfile: OUT,
  format: 'cjs',
  platform: 'node',
  define: { 'import.meta.url': '__filename' },
  logLevel: 'warning',
})
const require_ = createRequire(import.meta.url)
const { defaultSpawn } = require_(`../${OUT}`)

function run(command, write) {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS}ms; output: ${JSON.stringify(output)}`)), TIMEOUT_MS)
    const pty = defaultSpawn('/bin/sh', ['-c', command], { cwd: process.cwd(), env: process.env, cols: 80, rows: 24 })
    pty.onData((data) => {
      output += data
      if (write !== undefined && output.includes('READY')) write(pty)
    })
    pty.onExit(() => {
      clearTimeout(timer)
      resolve(output)
    })
  })
}

async function abi() {
  const output = await run(`echo ${MARKER}`)
  if (!output.includes(MARKER)) throw new Error(`expected ${JSON.stringify(MARKER)}, got ${JSON.stringify(output)}`)
  return `pty output ${JSON.stringify(output.trim())}`
}

async function bytes() {
  let written = false
  const count = REPORT_BYTES.length
  const output = await run(`stty raw -echo; echo READY; dd bs=1 count=${count} 2>/dev/null | od -An -tu1`, (pty) => {
    if (written) return
    written = true
    pty.writeBinary(String.fromCharCode(...REPORT_BYTES))
  })
  const received = (output.match(/\d+/g) ?? []).map(Number)
  const expected = REPORT_BYTES.join(' ')
  if (received.join(' ') !== expected) {
    throw new Error(`the pty received ${received.length} bytes [${received.join(' ')}], expected ${count} [${expected}]`)
  }
  return `${count} bytes in, ${count} bytes out [${expected}]`
}

try {
  console.log(`verify:pty ok — abi: ${await abi()}`)
  console.log(`verify:pty ok — writeBinary: ${await bytes()}`)
  app.exit(0)
} catch (error) {
  console.log(`verify:pty FAILED — ${error instanceof Error ? error.message : String(error)}`)
  app.exit(1)
}
