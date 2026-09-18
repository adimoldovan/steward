import { describe, expect, it } from 'vitest'
import { Semaphore } from '../../../src/main/semaphore.ts'

/**
 * The fair FIFO limiter behind `runCli` (survey §3.3). Every rule here is one a cheaper semaphore
 * gets wrong: an unfair one lets an arriving caller overtake a waiter, and one that releases only on
 * success leaks a slot per throwing task until nothing runs at all.
 */

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Semaphore', () => {
  it('runs up to its slot count at once and holds the rest back', async () => {
    const semaphore = new Semaphore(2)
    const gates = [deferred(), deferred(), deferred()]
    const started: number[] = []

    const runs = gates.map((gate, index) =>
      semaphore.run(async () => {
        started.push(index)
        await gate.promise
      }),
    )

    await Promise.resolve()
    expect(started).toEqual([0, 1])

    gates[0]!.resolve()
    await runs[0]
    expect(started).toEqual([0, 1, 2])

    gates[1]!.resolve()
    gates[2]!.resolve()
    await Promise.all(runs)
  })

  // MUTATION: returning a released slot to the pool instead of handing it to the head of the queue
  // passes the cap test above and fails this one — an arriving caller would win the race against a
  // waiter that has been queued since before it existed.
  it('resumes waiters in arrival order', async () => {
    const semaphore = new Semaphore(1)
    const first = deferred()
    const order: string[] = []

    const held = semaphore.run(async () => {
      order.push('held')
      await first.promise
    })
    const queued = ['a', 'b', 'c'].map((name) => semaphore.run(async () => void order.push(name)))

    first.resolve()
    await held
    await Promise.all(queued)

    expect(order).toEqual(['held', 'a', 'b', 'c'])
  })

  // MUTATION: releasing outside a `finally` leaves this hanging forever on the second call.
  it('releases the slot when a task throws', async () => {
    const semaphore = new Semaphore(1)

    await expect(semaphore.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')

    expect(await semaphore.run(async () => 'ran')).toBe('ran')
  })

  it('gives back the task’s own value', async () => {
    expect(await new Semaphore(1).run(async () => 42)).toBe(42)
  })
})
