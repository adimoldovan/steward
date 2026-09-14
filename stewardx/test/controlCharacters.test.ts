import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Resolved from this file, not from `process.cwd()` — the same reason `cssBundle.test.ts` gives.
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
const SCAN_DIRS = ['src', 'test', 'e2e']

/**
 * A raw NUL byte has reached a committed test file twice in this phase. Git then classifies the
 * file as binary, so no line of it is reviewable as a diff — which is how it survived review both
 * times. This walks every file under `src/`, `test/` and `e2e/` and fails, naming the file and byte
 * offset, on any C0 control byte other than tab, LF and CR.
 */
const ALLOWED_CONTROL_BYTES = new Set([0x09, 0x0a, 0x0d])

export function isForbiddenControlByte(byte: number): boolean {
  return byte <= 0x1f && !ALLOWED_CONTROL_BYTES.has(byte)
}

export function listFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...listFiles(path))
    else files.push(path)
  }
  return files
}

function offendersIn(files: string[]): string[] {
  const offenders: string[] = []
  for (const file of files) {
    const bytes = readFileSync(file)
    for (let offset = 0; offset < bytes.length; offset++) {
      if (isForbiddenControlByte(bytes[offset] as number)) {
        offenders.push(`${file}:${offset} (0x${(bytes[offset] as number).toString(16).padStart(2, '0')})`)
        break
      }
    }
  }
  return offenders
}

describe('control characters', () => {
  it('no file under src/, test/ or e2e/ contains a literal control character other than tab/LF/CR', () => {
    const offenders = SCAN_DIRS.flatMap((dir) => offendersIn(listFiles(join(repoRoot, dir))))
    expect(offenders).toEqual([])
  })

  // F1: the check above is correct today, but nothing pins its own logic — narrowing the byte
  // range or dropping a scan directory ships green. This asserts the byte table directly (both
  // sides — 0x09/0x0d are never hit by the real tree, so a degenerate table would ship green
  // too) and proves the walker actually reaches a nested file and names its offset.
  it('classifies every C0 byte, and the walker reaches a planted byte in a nested directory', async () => {
    const forbidden = [0x00, 0x08, 0x0b, 0x0c, 0x0e, 0x1f]
    const allowed = [0x09, 0x0a, 0x0d, 0x20, 0x41]
    for (const byte of forbidden) expect(isForbiddenControlByte(byte)).toBe(true)
    for (const byte of allowed) expect(isForbiddenControlByte(byte)).toBe(false)

    const root = await mkdtemp(join(tmpdir(), 'stewardx-control-chars-'))
    try {
      const nested = join(root, 'a', 'b')
      await mkdir(nested, { recursive: true })
      const planted = join(nested, 'planted.txt')
      await writeFile(planted, `ok${String.fromCharCode(0x00)}rest`)

      const offenders = offendersIn(listFiles(root))
      expect(offenders).toHaveLength(1)
      expect(offenders[0]).toMatch(new RegExp(`^${planted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:2 `))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
