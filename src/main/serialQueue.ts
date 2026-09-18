/**
 * A FIFO of async tasks: each starts only when the one before it has settled, so callers that
 * contend for a single resource — `.git/index.lock`, one config file — cannot interleave. A
 * rejected task does not stall the queue; the next one still runs.
 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
