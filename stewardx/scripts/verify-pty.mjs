// Proves node-pty was rebuilt against Electron's ABI, without opening a window.
// Run with: npm run verify:pty
import { app } from 'electron'
import { spawn } from 'node-pty'

app.dock?.hide()

const MARKER = 'stewardx-pty-ok'
const TIMEOUT_MS = 5000

let output = ''
let settled = false

function finish(code, message) {
  if (settled) return
  settled = true
  console.log(message)
  app.exit(code)
}

const pty = spawn('/bin/sh', ['-c', `echo ${MARKER}`], {
  cwd: process.cwd(),
  env: process.env,
  cols: 80,
  rows: 24,
})

pty.onData((data) => {
  output += data
})

pty.onExit(() => {
  if (output.includes(MARKER)) {
    finish(0, `verify:pty ok — pty output: ${JSON.stringify(output.trim())}`)
  } else {
    finish(1, `verify:pty FAILED — expected output to contain ${JSON.stringify(MARKER)}, got: ${JSON.stringify(output)}`)
  }
})

setTimeout(() => {
  finish(1, `verify:pty FAILED — timed out after ${TIMEOUT_MS}ms waiting for the pty to exit. Output so far: ${JSON.stringify(output)}`)
}, TIMEOUT_MS)
