export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Waits for `ready`, throwing if it has not come true by `ceiling`. Fast when the thing happens and
 * slow only when it genuinely did not, which is the opposite of a fixed sleep — the machine this
 * runs on is shared, so a sleep long enough to be reliable is also long enough to make the suite
 * unpleasant.
 *
 * It throws rather than returning, because a caller that waits for a signal and then asserts the
 * signal arrived reads as a pass when the wait quietly gives up and the assertion is a negative
 * one. `fileSystem.test.ts`'s object-store churn test was green for exactly that reason under a
 * sandbox where every `fs.watch` fails: `warm()` timed out, and `expect(signals).toEqual([])` then
 * held of a watcher that had never delivered anything at all.
 */
export async function until(ready: () => boolean, ceiling = 5000): Promise<void> {
  const deadline = Date.now() + ceiling
  while (!ready() && Date.now() < deadline) await sleep(20)
  if (!ready()) throw new Error(`until: condition still false after ${ceiling}ms`)
}
