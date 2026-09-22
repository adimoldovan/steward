import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { encodeProjectPath } from '../../../src/shared/claudeCommand.ts'
import { singleQuoted } from '../../../src/shared/shellQuoting.ts'
import { hookSettings } from '../../../src/shared/claudeHook.ts'
import {
  ensureSpace,
  hasLaunched,
  hasSpace,
  hasStoredSession,
  hasTranscript,
  installHook,
  liveSessionID,
  markLaunched,
  mostRecentSessionID,
  removeSpace,
  seedSpace,
} from '../../../src/main/claudeSpaces.ts'

const ID_A = '11111111-1111-4111-8111-111111111111'
const ID_B = '22222222-2222-4222-8222-222222222222'

let temp: string
let previousConfigDir: string | undefined
let previousHome: string | undefined

function sidecar(id: string): string {
  return join(temp, 'config', 'claude-sessions', id, 'live-session')
}

function writeSidecar(id: string, content: string): void {
  mkdirSync(join(temp, 'config', 'claude-sessions', id), { recursive: true })
  writeFileSync(sidecar(id), content, 'utf8')
}

function projectDir(cwd: string): string {
  return join(temp, 'home', '.claude', 'projects', encodeProjectPath(cwd))
}

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'stewardx-spaces-'))
  previousConfigDir = process.env.STEWARDX_CONFIG_DIR
  previousHome = process.env.HOME
  process.env.STEWARDX_CONFIG_DIR = join(temp, 'config')
  process.env.HOME = join(temp, 'home')
  mkdirSync(join(temp, 'home'), { recursive: true })
})

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.STEWARDX_CONFIG_DIR
  else process.env.STEWARDX_CONFIG_DIR = previousConfigDir
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  rmSync(temp, { recursive: true, force: true })
})

describe('sidecars', () => {
  it('reads no space when the sidecar is absent', () => {
    expect(hasSpace('wt1')).toBe(false)
    expect(liveSessionID('wt1')).toBeNull()
  })

  it('reads a present sidecar', () => {
    writeSidecar('wt1', ID_A)
    expect(hasSpace('wt1')).toBe(true)
    expect(liveSessionID('wt1')).toBe(ID_A)
  })

  it('treats an empty sidecar as a space with no live id', () => {
    writeSidecar('wt1', '')
    expect(hasSpace('wt1')).toBe(true)
    expect(liveSessionID('wt1')).toBeNull()
  })

  it('rejects a corrupt sidecar', () => {
    writeSidecar('wt1', 'not-a-uuid')
    expect(liveSessionID('wt1')).toBeNull()
  })

  it('trims surrounding whitespace before validating', () => {
    writeSidecar('wt1', `  ${ID_A}\n`)
    expect(liveSessionID('wt1')).toBe(ID_A)
  })

  it('writes the sidecar with no trailing newline', () => {
    seedSpace('wt1', ID_A)
    expect(readFileSync(sidecar('wt1'), 'utf8')).toBe(ID_A)
  })

  it('ensureSpace seeds only when the sidecar is absent', () => {
    ensureSpace('wt1', ID_A)
    expect(liveSessionID('wt1')).toBe(ID_A)
    ensureSpace('wt1', ID_B)
    expect(liveSessionID('wt1')).toBe(ID_A)
  })

  it('seedSpace overwrites unconditionally', () => {
    seedSpace('wt1', ID_A)
    seedSpace('wt1', ID_B)
    expect(liveSessionID('wt1')).toBe(ID_B)
  })

  it('removeSpace drops the sidecar and leaves other spaces alone', () => {
    seedSpace('wt1', ID_A)
    seedSpace('wt2', ID_B)

    removeSpace('wt1')

    expect(hasSpace('wt1')).toBe(false)
    expect(existsSync(join(temp, 'config', 'claude-sessions', 'wt1'))).toBe(false)
    expect(liveSessionID('wt2')).toBe(ID_B)
  })

  it('removeSpace is a no-op for a space that has none', () => {
    expect(() => removeSpace('never-seeded')).not.toThrow()
    expect(hasSpace('never-seeded')).toBe(false)
  })

  it('refuses a traversal id instead of collapsing the join and wiping the config dir', () => {
    seedSpace('sibling', ID_A)
    const configDir = join(temp, 'config')

    expect(() => removeSpace('..')).not.toThrow()

    expect(existsSync(configDir)).toBe(true)
    expect(liveSessionID('sibling')).toBe(ID_A)
  })

  it('refuses an empty or path-segmented id the same way', () => {
    seedSpace('sibling', ID_A)
    const configDir = join(temp, 'config')

    expect(() => removeSpace('')).not.toThrow()
    expect(() => removeSpace('a/b')).not.toThrow()

    expect(existsSync(configDir)).toBe(true)
    expect(liveSessionID('sibling')).toBe(ID_A)
  })

  // The marker a wrapped command's `--continue` is decided by: a workspace can be marked without
  // being a space, and a space is not marked by being seeded.
  it('marks a launch independently of the sidecar, and refuses an invalid id', () => {
    expect(hasLaunched('wt1')).toBe(false)

    markLaunched('wt1')
    expect(hasLaunched('wt1')).toBe(true)
    expect(hasSpace('wt1')).toBe(false)

    seedSpace('wt2', ID_A)
    expect(hasLaunched('wt2')).toBe(false)

    expect(() => markLaunched('..')).not.toThrow()
    expect(hasLaunched('..')).toBe(false)
  })

  it('never writes a sidecar for an invalid id either', () => {
    expect(() => seedSpace('..', ID_A)).not.toThrow()
    expect(hasSpace('..')).toBe(false)
    expect(() => ensureSpace('a/b', ID_A)).not.toThrow()
    expect(hasSpace('a/b')).toBe(false)
  })
})

describe('installHook', () => {
  const settingsRoot = (): string => join(temp, 'config', 'claude-sessions')
  const settingsPath = (): string => join(settingsRoot(), 'hook-settings.json')

  it('bakes the sidecar root the launcher reads into the hook', () => {
    installHook()
    expect(readFileSync(settingsPath(), 'utf8')).toContain(singleQuoted(settingsRoot()))
  })

  it('writes the settings file and returns its path', () => {
    expect(installHook()).toBe(settingsPath())
    expect(readFileSync(settingsPath(), 'utf8')).toBe(hookSettings(settingsRoot()))
  })

  it('does not rewrite an identical file', () => {
    installHook()
    utimesSync(settingsPath(), new Date(0), new Date(0))
    installHook()
    expect(statSync(settingsPath()).mtimeMs).toBe(0)
  })

  it('rewrites a differing file', () => {
    installHook()
    writeFileSync(settingsPath(), '{"hooks":{}}', 'utf8')
    expect(installHook()).toBe(settingsPath())
    expect(readFileSync(settingsPath(), 'utf8')).toBe(hookSettings(settingsRoot()))
  })
})

describe('the transcript store', () => {
  const cwd = '/Users/x/projects/demo'

  it('finds no transcript when the project directory is absent', () => {
    expect(hasTranscript(cwd, ID_A)).toBe(false)
    expect(hasStoredSession(cwd)).toBe(false)
  })

  it('finds no stored session in an empty project directory', () => {
    mkdirSync(projectDir(cwd), { recursive: true })
    expect(hasStoredSession(cwd)).toBe(false)
  })

  it('ignores files that are not transcripts', () => {
    mkdirSync(projectDir(cwd), { recursive: true })
    writeFileSync(join(projectDir(cwd), 'notes.txt'), '', 'utf8')
    expect(hasStoredSession(cwd)).toBe(false)
  })

  it('finds a stored session and the specific transcript', () => {
    mkdirSync(projectDir(cwd), { recursive: true })
    writeFileSync(join(projectDir(cwd), `${ID_A}.jsonl`), '', 'utf8')
    expect(hasStoredSession(cwd)).toBe(true)
    expect(hasTranscript(cwd, ID_A)).toBe(true)
    expect(hasTranscript(cwd, ID_B)).toBe(false)
  })

  describe('mostRecentSessionID', () => {
    function transcript(sessionID: string, modified: number): void {
      mkdirSync(projectDir(cwd), { recursive: true })
      const path = join(projectDir(cwd), `${sessionID}.jsonl`)
      writeFileSync(path, '', 'utf8')
      utimesSync(path, new Date(modified), new Date(modified))
    }

    it('is null with no project directory and with no transcripts in it', () => {
      expect(mostRecentSessionID(cwd)).toBeNull()
      mkdirSync(projectDir(cwd), { recursive: true })
      expect(mostRecentSessionID(cwd)).toBeNull()
    })

    it('returns the newest transcript, which is what --continue would resume', () => {
      transcript(ID_A, 1_000)
      transcript(ID_B, 2_000)
      expect(mostRecentSessionID(cwd)).toBe(ID_B)
      utimesSync(join(projectDir(cwd), `${ID_A}.jsonl`), new Date(3_000), new Date(3_000))
      expect(mostRecentSessionID(cwd)).toBe(ID_A)
    })

    it('ignores a stem that is not a session id, however recent', () => {
      transcript(ID_A, 1_000)
      const stray = join(projectDir(cwd), 'agent-notes.jsonl')
      writeFileSync(stray, '', 'utf8')
      utimesSync(stray, new Date(9_000), new Date(9_000))
      writeFileSync(join(projectDir(cwd), `${ID_B}.txt`), '', 'utf8')
      expect(mostRecentSessionID(cwd)).toBe(ID_A)
    })
  })
})
