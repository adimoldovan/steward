import { readdirSync, readFileSync, statSync } from 'node:fs'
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

function isForbiddenControlByte(byte: number): boolean {
  return byte <= 0x1f && !ALLOWED_CONTROL_BYTES.has(byte)
}

function listFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...listFiles(path))
    else files.push(path)
  }
  return files
}

describe('control characters', () => {
  it('no file under src/, test/ or e2e/ contains a literal control character other than tab/LF/CR', () => {
    const offenders: string[] = []
    for (const dir of SCAN_DIRS) {
      for (const file of listFiles(join(repoRoot, dir))) {
        const bytes = readFileSync(file)
        for (let offset = 0; offset < bytes.length; offset++) {
          if (isForbiddenControlByte(bytes[offset] as number)) {
            offenders.push(`${file}:${offset} (0x${(bytes[offset] as number).toString(16).padStart(2, '0')})`)
            break
          }
        }
      }
    }
    expect(offenders).toEqual([])
  })
})
