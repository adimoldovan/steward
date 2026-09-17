// Runs probe.mjs PROBE_RUNS times (default 10) per configuration and prints a table of aborts.
// Run from stewardx/: node scripts/quit-abort-probe/run.mjs
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const electron = createRequire(import.meta.url)('electron')
const probe = join(dirname(fileURLToPath(import.meta.url)), 'probe.mjs')
const RUNS = Number(process.env.PROBE_RUNS ?? 10)
const PTYS = process.env.PROBE_PTYS ?? '12'
const RUN_TIMEOUT_MS = 20000

const CONFIGS = [
  { mode: 'leave', output: 'idle' },
  { mode: 'drain', output: 'idle' },
  { mode: 'leave', output: 'busy' },
  { mode: 'drain', output: 'busy' },
]

async function runOnce(config) {
  const home = await mkdtemp(join(tmpdir(), 'quit-abort-probe-'))
  const env = { ...process.env, PROBE_MODE: config.mode, PROBE_OUTPUT: config.output, PROBE_PTYS: PTYS, PROBE_HOME: home }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(electron, [probe], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  let reportedAt = null
  let hung = false
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    if (reportedAt === null && /^\{.*\n/m.test(stdout)) reportedAt = Date.now()
  })
  const timer = setTimeout(() => {
    hung = true
    child.kill('SIGKILL')
  }, RUN_TIMEOUT_MS)
  const [code, signal] = await new Promise((resolve) => child.on('exit', (...exit) => resolve(exit)))
  const exitedAt = Date.now()
  clearTimeout(timer)
  await rm(home, { recursive: true, force: true })

  let result = null
  try {
    result = JSON.parse(stdout.split('\n').find((line) => line.startsWith('{')) ?? '')
  } catch {}
  // A setup failure reports an error; an abort that lost the report line still counts as an abort.
  const failed = hung || result?.error !== undefined
  const ok = !failed && result !== null
  return {
    code,
    signal,
    stdout,
    stderr,
    ok,
    hung,
    error: result?.error,
    aborted: !failed && (signal === 'SIGABRT' || (code !== null && code !== 0)),
    // The drain, plus report line to process exit.
    quitMs: ok && reportedAt !== null ? result.drainMs + (exitedAt - reportedAt) : null,
  }
}

function median(values) {
  if (values.length === 0) return '-'
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return String(sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2))
}

const rows = []
for (const config of CONFIGS) {
  const name = `${config.mode}/${config.output}`
  const results = []
  for (let run = 1; run <= RUNS; run += 1) {
    const result = await runOnce(config)
    results.push(result)
    const outcome = result.hung ? 'hung' : result.aborted ? 'ABORT' : !result.ok ? `no result (${result.error ?? 'no report line'})` : 'clean'
    console.log(`${name} run ${run}/${RUNS}: ${outcome} (code ${result.code}, signal ${result.signal})`)
    if (!result.ok && !result.aborted) {
      console.log(result.stdout.trim())
      console.log(result.stderr.trim().split('\n').slice(-20).join('\n'))
      process.exit(1)
    }
  }
  rows.push({
    configuration: name,
    runs: RUNS,
    aborts: results.filter((r) => r.aborted).length,
    'no result': results.filter((r) => !r.ok && !r.aborted).length,
    'median quit ms': median(results.filter((r) => r.quitMs !== null).map((r) => r.quitMs)),
  })
}

console.log(`\n${PTYS} ptys per run`)
console.table(rows)
