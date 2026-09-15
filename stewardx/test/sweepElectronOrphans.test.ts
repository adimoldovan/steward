import { describe, expect, it } from 'vitest'
import { parseProcessLine, selectOwnE2EOrphans } from '../scripts/sweep-electron-orphans.mjs'

const PREFIX = '/Users/me/code/steward/stewardx/node_modules/electron/dist/Electron.app/'
const OWN_PID = 999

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
    const processes = [{ pid: 100, ppid: 1, command: `${PREFIX}Contents/MacOS/Electron .` }]
    expect(selectOwnE2EOrphans(processes, PREFIX, OWN_PID)).toEqual([])
  })

  it('matches a playwright-launched main process and reports it', () => {
    const processes = [
      { pid: 200, ppid: 1, command: `${PREFIX}Contents/MacOS/Electron -r ${PREFIX}../playwright-core/lib/server/electron/loader.js` },
    ]
    expect(selectOwnE2EOrphans(processes, PREFIX, OWN_PID)).toEqual(processes)
  })

  it('also sweeps a helper process, which carries no playwright-core marker of its own, by its ppid', () => {
    const main = { pid: 200, ppid: 1, command: `${PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    const helper = { pid: 201, ppid: 200, command: `${PREFIX}Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process` }
    const unrelated = { pid: 300, ppid: 1, command: '/Applications/Beeper Desktop.app/Contents/MacOS/Beeper Desktop' }
    expect(selectOwnE2EOrphans([main, helper, unrelated], PREFIX, OWN_PID)).toEqual([main, helper])
  })

  it('never matches its own pid, even if the command line happens to qualify', () => {
    const processes = [{ pid: OWN_PID, ppid: 1, command: `${PREFIX}Contents/MacOS/Electron -r .../playwright-core/x` }]
    expect(selectOwnE2EOrphans(processes, PREFIX, OWN_PID)).toEqual([])
  })

  it('spares another app entirely, prefix and all', () => {
    const processes = [{ pid: 400, ppid: 1, command: '/Applications/Linear.app/Contents/MacOS/Linear' }]
    expect(selectOwnE2EOrphans(processes, PREFIX, OWN_PID)).toEqual([])
  })

  it('spares a matched main process (and its helpers) whose parent is a still-live Playwright process', () => {
    const worker = { pid: 500, ppid: 450, command: '/usr/bin/node /path/to/playwright/lib/worker/workerProcessEntry.js' }
    const main = { pid: 501, ppid: 500, command: `${PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    const helper = { pid: 502, ppid: 501, command: `${PREFIX}Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process` }
    expect(selectOwnE2EOrphans([worker, main, helper], PREFIX, OWN_PID)).toEqual([])
  })

  it('sweeps a matched main process (and its helpers) whose parent pid is no longer in the process table', () => {
    const main = { pid: 600, ppid: 550, command: `${PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    const helper = { pid: 601, ppid: 600, command: `${PREFIX}Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process` }
    expect(selectOwnE2EOrphans([main, helper], PREFIX, OWN_PID)).toEqual([main, helper])
  })

  it('sweeps a matched main process whose parent is present but is not a Playwright process', () => {
    const shell = { pid: 700, ppid: 1, command: '/bin/zsh -l -i' }
    const main = { pid: 701, ppid: 700, command: `${PREFIX}Contents/MacOS/Electron -r .../playwright-core/lib/server/electron/loader.js` }
    expect(selectOwnE2EOrphans([shell, main], PREFIX, OWN_PID)).toEqual([main])
  })
})
