const UNITS: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 60 * 60],
  ['month', 30 * 24 * 60 * 60],
  ['week', 7 * 24 * 60 * 60],
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
]

/**
 * `seconds` relative to now — negative for the past — in the largest unit that fits. Rounded, not
 * truncated, as `RelativeDateTimeFormatter` is: a deadline seven days out read a millisecond late
 * truncates to "in 6 days", which is a different promise from the one the archive warning made.
 */
export function formatRelative(seconds: number, format: Intl.RelativeTimeFormat): string {
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit)
  }
  // `-0`, not `0`, for a delta that rounds to nothing: `Intl` reads `+0` as the future, so a
  // worktree archived a moment ago would otherwise be captioned "Archived in 0 seconds".
  const rounded = Math.round(seconds)
  return format.format(rounded === 0 ? -0 : rounded, 'second')
}
