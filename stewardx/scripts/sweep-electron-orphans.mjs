// Kills leftover Electron processes from *this checkout* before test:e2e starts, so a prior run's
// timeout-and-kill doesn't leave a process that competes with the next launch for firstWindow()
// and starts the spiral described at P6-R34. Matches only this project's own Electron binary path
// (main process and its helpers all live under node_modules/electron/dist/Electron.app here), never
// a bare process-name match — this machine runs other Electron apps and other agents' work.
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const stewardxRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const ownElectronPrefix = join(stewardxRoot, 'node_modules', 'electron', 'dist', 'Electron.app') + '/'

function listProcesses() {
  const output = execFileSync('ps', ['-ww', '-eo', 'pid=,command='], { encoding: 'utf8' })
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const spaceIndex = line.indexOf(' ')
      return { pid: Number(line.slice(0, spaceIndex)), command: line.slice(spaceIndex + 1) }
    })
}

const ownPid = process.pid
const orphans = listProcesses().filter(
  (process_) => process_.pid !== ownPid && process_.command.startsWith(ownElectronPrefix),
)

if (orphans.length === 0) {
  console.log('sweep-electron-orphans: none found')
} else {
  for (const orphan of orphans) {
    try {
      process.kill(orphan.pid, 'SIGKILL')
      console.log(`sweep-electron-orphans: killed pid ${orphan.pid} — ${orphan.command}`)
    } catch (error) {
      console.log(`sweep-electron-orphans: could not kill pid ${orphan.pid} — ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
