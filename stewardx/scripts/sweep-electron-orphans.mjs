// Kills leftover Electron processes from *this checkout's own e2e runs* before test:e2e starts, so a
// prior run's timeout-and-kill doesn't leave a process that competes with the next launch for
// firstWindow() and starts the spiral described at P6-R34. The match is deliberately narrower than
// "this project's Electron binary": that path is also what a hand-started `npx electron .` (what
// `run.sh` execs) runs from, and this machine runs other Electron apps and other agents' work besides.
// Playwright injects its own loader with `-r .../playwright-core/...`, present on every process it
// launches and on none that a person starts by hand, so requiring it in the command line is what tells
// the two apart. The Electron helpers (gpu/utility/renderer) don't carry that loader argument
// themselves, so they're matched by having a launched main process as their `ppid` instead. A live e2e
// run's Electron still has, as its parent, a worker under this checkout's own
// node_modules/playwright/; an orphan's parent is gone or is something else, which is what tells the
// two apart on a machine running more than one e2e run at once.
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const stewardxRoot = dirname(dirname(fileURLToPath(import.meta.url)))
export const ownElectronPrefix = join(stewardxRoot, 'node_modules', 'electron', 'dist', 'Electron.app') + '/'
export const ownPlaywrightPrefix = join(stewardxRoot, 'node_modules', 'playwright') + '/'
const PLAYWRIGHT_MARKER = 'playwright-core'

export function parseProcessLine(line) {
  const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(line.trim())
  if (match === null) return null
  return { pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }
}

function listProcesses() {
  const output = execFileSync('ps', ['-ww', '-eo', 'pid=,ppid=,command='], { encoding: 'utf8' })
  return output
    .split('\n')
    .map(parseProcessLine)
    .filter((process_) => process_ !== null)
}

/** This project's own orphaned e2e Electron processes: matched main processes whose Playwright parent is gone, plus any process — a helper — parented by one of them. */
export function selectOwnE2EOrphans(processes, electronPrefix, playwrightPrefix, ownPid) {
  const byPid = new Map(processes.map((process_) => [process_.pid, process_]))
  const launchedPids = new Set(
    processes
      .filter((process_) => process_.pid !== ownPid && process_.command.startsWith(electronPrefix) && process_.command.includes(PLAYWRIGHT_MARKER))
      .filter((process_) => {
        const parent = byPid.get(process_.ppid)
        return parent === undefined || !parent.command.includes(playwrightPrefix)
      })
      .map((process_) => process_.pid),
  )
  return processes.filter((process_) => launchedPids.has(process_.pid) || launchedPids.has(process_.ppid))
}

function main() {
  const orphans = selectOwnE2EOrphans(listProcesses(), ownElectronPrefix, ownPlaywrightPrefix, process.pid)

  if (orphans.length === 0) {
    console.log('sweep-electron-orphans: none found')
    return
  }
  for (const orphan of orphans) {
    try {
      process.kill(orphan.pid, 'SIGKILL')
      console.log(`sweep-electron-orphans: killed pid ${orphan.pid} — ${orphan.command}`)
    } catch (error) {
      console.log(`sweep-electron-orphans: could not kill pid ${orphan.pid} — ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function invokedDirectly() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) main()
