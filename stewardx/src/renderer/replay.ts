/**
 * Which of the chunks that arrived while the snapshot was in flight still have to be written.
 *
 * A pane subscribes to live output first and holds what arrives, so nothing is lost; the snapshot
 * that follows was read later and therefore already ends with some of it. Writing that overlap
 * twice would not just double a line — a repeated fragment of a CSI sequence desynchronises the
 * parser — so the longest overlap is dropped. Text that merely repeats the snapshot's tail goes
 * with it, so a handful of characters can be lost instead; what is written is always a well-formed
 * stream, only shorter. The scan is quadratic in the held text, which is a few chunks from a
 * sub-millisecond window.
 */
export function pendingAfterReplay(buffered: string, queued: string): string {
  for (let length = Math.min(buffered.length, queued.length); length > 0; length--) {
    if (buffered.endsWith(queued.slice(0, length))) return queued.slice(length)
  }
  return queued
}
