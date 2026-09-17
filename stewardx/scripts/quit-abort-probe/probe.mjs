// Spawns N ptys, then quits, to measure whether draining them first stops the quit abort (P9-R5).
// Run through run.mjs, not by hand. Env: PROBE_MODE leave|drain, PROBE_OUTPUT idle|busy,
// PROBE_PTYS (default 12), PROBE_HOME (sandbox HOME for the shells; a fresh mkdtemp if unset).
import { app } from 'electron'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const step = (name) => process.stderr.write(`probe: ${name}\n`)
step('loaded')
app.dock?.hide()

const MODE = process.env.PROBE_MODE ?? 'leave'
const OUTPUT = process.env.PROBE_OUTPUT ?? 'idle'
const PTYS = Number(process.env.PROBE_PTYS ?? 12)
const FIRST_OUTPUT_TIMEOUT_MS = 15000
const DRAIN_BOUND_MS = 3000

async function fail(error) {
  await new Promise((resolve) => process.stdout.write(`${JSON.stringify({ error })}\n`, resolve))
  app.exit(2)
  await new Promise(() => {})
}

if (!['leave', 'drain'].includes(MODE) || !['idle', 'busy'].includes(OUTPUT) || !(PTYS > 0)) {
  await fail(`bad config: mode=${MODE} output=${OUTPUT} ptys=${PTYS}`)
}

const home = process.env.PROBE_HOME ?? mkdtempSync(join(tmpdir(), 'quit-abort-probe-'))
// An empty .zshrc keeps zsh from offering its new-user setup in a HOME with no dotfiles.
writeFileSync(join(home, '.zshrc'), '')

// idle: the pane's own spawn. busy: data callbacks are still in flight when the quit starts.
const [shell, args] =
  OUTPUT === 'busy'
    ? ['/bin/sh', ['-c', 'while :; do echo tick; sleep 0.01; done']]
    : [process.env.SHELL ?? '/bin/zsh', ['-l', '-i']]
const env = { ...process.env, HOME: home, ZDOTDIR: home }
delete env.ELECTRON_RUN_AS_NODE

const { spawn } = createRequire(import.meta.url)('node-pty')

// Never await ready at the top level: Electron holds ready until the ESM entry finishes loading.
async function main() {
  step('ready')

  let exitsSeen = 0
  const ptys = []
  const exited = []
  const printed = []
  for (let index = 0; index < PTYS; index += 1) {
    const pty = spawn(shell, args, { cwd: home, env, cols: 80, rows: 24 })
    ptys.push(pty)
    printed.push(new Promise((resolve) => pty.onData(() => resolve())))
    exited.push(
      new Promise((resolve) =>
        pty.onExit(() => {
          exitsSeen += 1
          resolve()
        }),
      ),
    )
  }

  step('spawned')
  const timedOut = await Promise.race([
    Promise.all(printed).then(() => false),
    new Promise((resolve) => setTimeout(() => resolve(true), FIRST_OUTPUT_TIMEOUT_MS)),
  ])
  if (timedOut) {
    for (const pty of ptys) pty.kill()
    await fail(`not every pty printed within ${FIRST_OUTPUT_TIMEOUT_MS} ms`)
  }

  step('every pty printed')

  // Quits once the line is flushed: stdout to a pipe is asynchronous on macOS, and an abort would lose it.
  function reportThenQuit(drainMs) {
    const line = JSON.stringify({ mode: MODE, ptys: PTYS, output: OUTPUT, exitsBeforeQuit: exitsSeen, drainMs })
    process.stdout.write(`${line}\n`, () => {
      step('quitting')
      app.quit()
    })
  }

  if (MODE === 'drain') {
    let drained = false
    app.on('before-quit', (event) => {
      if (drained) return
      event.preventDefault()
      drained = true
      const started = Date.now()
      step('draining')
      for (const pty of ptys) pty.kill()
      const bound = new Promise((resolve) => setTimeout(resolve, DRAIN_BOUND_MS))
      void Promise.race([Promise.all(exited), bound]).then(() => {
        reportThenQuit(Date.now() - started)
      })
    })
    app.quit()
  } else {
    reportThenQuit(0)
  }
}

step('waiting for ready')
void app.whenReady().then(main)
