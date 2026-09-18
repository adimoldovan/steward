import { describe, expect, it } from 'vitest'
import { decodeIdleEviction, DISABLED } from '../../../src/shared/idleEviction.ts'

/** Ported from `IdleEvictionConfigTests.swift`, plus the shapes JSON allows and Swift's decoder threw on. */
describe('decodeIdleEviction', () => {
  it('decodes a full block', () => {
    expect(decodeIdleEviction({ enabled: true, foregroundIdleMinutes: 45, outputQuietMinutes: 5 })).toEqual({
      enabled: true,
      foregroundIdleMinutes: 45,
      outputQuietMinutes: 5,
    })
  })

  it('fills a partial block with the defaults', () => {
    expect(decodeIdleEviction({ enabled: true })).toEqual({ enabled: true, foregroundIdleMinutes: 30, outputQuietMinutes: 2 })
  })

  it('decodes an empty object to DISABLED', () => {
    expect(decodeIdleEviction({})).toEqual(DISABLED)
  })

  it('stays disabled when enabled is absent', () => {
    expect(decodeIdleEviction({ foregroundIdleMinutes: 10 })).toEqual({
      enabled: false,
      foregroundIdleMinutes: 10,
      outputQuietMinutes: 2,
    })
  })

  it('falls back to the default for a negative threshold, and keeps enabled', () => {
    expect(decodeIdleEviction({ enabled: true, foregroundIdleMinutes: -5, outputQuietMinutes: -1 })).toEqual({
      enabled: true,
      foregroundIdleMinutes: 30,
      outputQuietMinutes: 2,
    })
  })

  it('falls back to the default for a threshold that is not finite', () => {
    // `JSON.parse('1e999')` is `Infinity`, which passes `>= 0` and would never let a session go idle.
    expect(
      decodeIdleEviction({ enabled: true, foregroundIdleMinutes: Number.POSITIVE_INFINITY, outputQuietMinutes: 5 }),
    ).toEqual({ enabled: true, foregroundIdleMinutes: 30, outputQuietMinutes: 5 })
  })

  it('keeps zero thresholds', () => {
    expect(decodeIdleEviction({ enabled: true, foregroundIdleMinutes: 0, outputQuietMinutes: 0 })).toEqual({
      enabled: true,
      foregroundIdleMinutes: 0,
      outputQuietMinutes: 0,
    })
  })

  it('reads an absent or non-object block as DISABLED', () => {
    for (const raw of [undefined, null, true, 5, 'on', []]) expect(decodeIdleEviction(raw)).toEqual(DISABLED)
  })

  it('reads a field of the wrong type as its default', () => {
    expect(
      decodeIdleEviction({ enabled: 'yes', foregroundIdleMinutes: '10', outputQuietMinutes: Number.NaN }),
    ).toEqual(DISABLED)
  })
})
