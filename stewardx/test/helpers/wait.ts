export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Waits for `ready`, giving up after `ceiling`. Fast when the thing happens and slow only when it
 * genuinely did not, which is the opposite of a fixed sleep — the machine this runs on is shared,
 * so a sleep long enough to be reliable is also long enough to make the suite unpleasant.
 */
export async function until(ready: () => boolean, ceiling = 5000): Promise<void> {
  const deadline = Date.now() + ceiling
  while (!ready() && Date.now() < deadline) await sleep(20)
}
