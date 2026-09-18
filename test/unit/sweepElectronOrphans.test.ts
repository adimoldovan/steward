import { describe, expect, it } from 'vitest'
import { parseProcessLine, selectOwnE2EOrphans } from '../../scripts/sweep-electron-orphans.mjs'

const ELECTRON_PREFIX = '/Users/me/code/steward/stewardx/node_modules/electron/dist/Electron.app/'
const PLAYWRIGHT_PREFIX = '/Users/me/code/steward/stewardx/node_modules/playwright/'
const OWN_PID = 999

function select(processes: { pid: number; ppid: number; command: string }[]) {
  return selectOwnE2EOrphans(processes, ELECTRON_PREFIX, PLAYWRIGHT_PREFIX, OWN_PID)
}

describe('parseProcessLine', () => {
  it('reads pid, ppid and the full command, spaces and all', () => {
    expect(parseProcessLine('  123   1  /bin/sh -c echo hi  ')).toEqual({
      pid: 123,
      ppid: 1,
      command: '/bin/sh -c echo hi',
    })
  })

  it('returns null for a line it cannot parse', () => {
    expect(parseProcessLine('not a ps line')).toBeNull()
  })
})

describe('selectOwnE2EOrphans', () => {
  it('spares a hand-started `npx electron .`, run.sh style, with no playwright-core in its command', () => {
    const processes = [{ pid: 100, ppid: 1, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron .` }]
    expect(select(processes)).toEqual([])
  })

  it('matches a playwright-launched main process and reports it', () => {
    const processes = [
      { pid: 200, ppid: 1, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` },
    ]
    expect(select(processes)).toEqual(processes)
  })

  it('also sweeps a helper process, which carries no playwright-core marker of its own, by its ppid', () => {
    const main = { pid: 200, ppid: 1, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    const helper = { pid: 201, ppid: 200, command: `${ELECTRON_PREFIX}Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process` }
    const unrelated = { pid: 300, ppid: 1, command: '/Applications/Beeper Desktop.app/Contents/MacOS/Beeper Desktop' }
    expect(select([main, helper, unrelated])).toEqual([main, helper])
  })

  it('never matches its own pid, even if the command line happens to qualify', () => {
    const processes = [{ pid: OWN_PID, ppid: 1, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron -r .../playwright-core/x` }]
    expect(select(processes)).toEqual([])
  })

  it('spares another app entirely, prefix and all', () => {
    const processes = [{ pid: 400, ppid: 1, command: '/Applications/Linear.app/Contents/MacOS/Linear' }]
    expect(select(processes)).toEqual([])
  })

  it('spares a matched main process (and its helpers) whose parent is a still-live Playwright worker, the measured shape', () => {
    const worker = {
      pid: 500,
      ppid: 450,
      command: `/Users/adi/.local/share/mise/installs/node/22.22.3/bin/node ${PLAYWRIGHT_PREFIX}lib/worker/workerProcessEntry.js`,
    }
    const main = { pid: 501, ppid: 500, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    const helper = { pid: 502, ppid: 501, command: `${ELECTRON_PREFIX}Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process` }
    expect(select([worker, main, helper])).toEqual([])
  })

  it('sweeps a matched main process whose parent merely says "playwright" outside this checkout’s node_modules/playwright/', () => {
    const notThisPlaywright = { pid: 550, ppid: 1, command: '/usr/bin/node /Users/someone/dev/playwright-notes/server.js' }
    const main = { pid: 551, ppid: 550, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    expect(select([notThisPlaywright, main])).toEqual([main])
  })

  it('sweeps a matched main process (and its helpers) whose parent pid is no longer in the process table', () => {
    const main = { pid: 600, ppid: 560, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    const helper = { pid: 601, ppid: 600, command: `${ELECTRON_PREFIX}Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process` }
    expect(select([main, helper])).toEqual([main, helper])
  })

  it('sweeps a matched main process whose parent is present but is not a Playwright process', () => {
    const shell = { pid: 700, ppid: 1, command: '/bin/zsh -l -i' }
    const main = { pid: 701, ppid: 700, command: `${ELECTRON_PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    expect(select([shell, main])).toEqual([main])
  })
})
