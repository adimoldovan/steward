/**
 * The top-level `idleEviction` block of `workspaces.json`. A
 * background workspace is idle when it has been out of the foreground for `foregroundIdleMinutes`
 * AND neither pane has printed for `outputQuietMinutes` — the AND keeps a quiet mid-task `claude`.
 */
export interface IdleEvictionConfig {
  readonly enabled: boolean
  readonly foregroundIdleMinutes: number
  readonly outputQuietMinutes: number
}

export const DISABLED: IdleEvictionConfig = { enabled: false, foregroundIdleMinutes: 30, outputQuietMinutes: 2 }

/** A negative threshold would make every background session idle on the first sweep. Zero is kept. */
function minutes(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * Each missing key takes its default, as does a negative threshold and a wrong type — one bad key
 * must not cost the workspace list.
 */
export function decodeIdleEviction(raw: unknown): IdleEvictionConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return DISABLED
  const block = raw as Record<string, unknown>
  return {
    enabled: block.enabled === true,
    foregroundIdleMinutes: minutes(block.foregroundIdleMinutes, DISABLED.foregroundIdleMinutes),
    outputQuietMinutes: minutes(block.outputQuietMinutes, DISABLED.outputQuietMinutes),
  }
}
