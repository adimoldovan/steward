/**
 * A fair, counting async semaphore: at most `slots` tasks run at once, and a task that has to wait
 * resumes in arrival order (port of `AsyncSemaphore.swift`). `SerialQueue` is the degenerate
 * concurrency-1 case and is deliberately *not* what the CLI runner uses — serializing every `gh`
 * call behind one slot would make a sidebar full of worktrees crawl (survey §3.3).
 *
 * Fairness comes from handing a released slot straight to the head of the queue rather than
 * returning it to the pool: an arriving caller can never overtake one already waiting, so a
 * background detector fan-out can't starve a pane the user just opened.
 */
export class Semaphore {
  private available: number
  private readonly waiters: Array<() => void> = []

  constructor(slots: number) {
    this.available = slots
  }

  /** Runs `task` once a slot is free. The slot is released however `task` settles, so a throwing task never leaks one. */
  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await task()
    } finally {
      this.release()
    }
  }

  private acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve)
    })
  }

  private release(): void {
    const next = this.waiters.shift()
    if (next === undefined) this.available += 1
    else next()
  }
}
