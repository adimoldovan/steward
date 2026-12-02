import { describe, expect, it } from 'vitest'
import { decodeIdleEviction, DISABLED } from '../../../src/shared/idleEviction.ts'

describe('decodeIdleEviction', () => {
  it.each([
    ['a full block', { enabled: true, foregroundIdleMinutes: 45, outputQuietMinutes: 5 }, [true, 45, 5]],
    ['a partial block', { enabled: true }, [true, 30, 2]],
    ['a block without enabled', { foregroundIdleMinutes: 10 }, [false, 10, 2]],
    ['negative thresholds', { enabled: true, foregroundIdleMinutes: -5, outputQuietMinutes: -1 }, [true, 30, 2]],
    // `JSON.parse('1e999')` is `Infinity`, which passes `>= 0` and would never let a session go idle.
    ['an infinite threshold', { enabled: true, foregroundIdleMinutes: Number.POSITIVE_INFINITY, outputQuietMinutes: 5 }, [true, 30, 5]],
    ['zero thresholds', { enabled: true, foregroundIdleMinutes: 0, outputQuietMinutes: 0 }, [true, 0, 0]],
    ['fields of the wrong type', { enabled: 'yes', foregroundIdleMinutes: '10', outputQuietMinutes: Number.NaN }, [false, 30, 2]],
  ] as const)('decodes %s', (_, raw, [enabled, foregroundIdleMinutes, outputQuietMinutes]) => {
    expect(decodeIdleEviction(raw)).toEqual({ enabled, foregroundIdleMinutes, outputQuietMinutes })
  })

  it.each([undefined, null, true, 5, 'on', []])('reads %j as DISABLED', (raw) => {
    expect(decodeIdleEviction(raw)).toEqual(DISABLED)
  })
})
