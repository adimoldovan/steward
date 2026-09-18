import { describe, expect, it } from 'vitest'
import { SerialQueue } from '../../../src/main/serialQueue.ts'

describe('SerialQueue', () => {
  it('runs enqueued tasks one at a time, never overlapping', async () => {
    const queue = new SerialQueue()
    let active = 0
    let maxActive = 0
    const order: number[] = []

    async function task(id: number): Promise<void> {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      order.push(id)
    }

    // MUTATION: a `run` that fires `task()` immediately instead of chaining onto `this.tail` would
    // let all three run concurrently — `maxActive` would read 3, not 1 — even though `order` could
    // still come out sorted by the shared 10ms delay.
    await Promise.all([queue.run(() => task(1)), queue.run(() => task(2)), queue.run(() => task(3))])

    expect(maxActive).toBe(1)
    expect(order).toEqual([1, 2, 3])
  })

  it('keeps the queue moving after a task rejects, rather than jamming forever', async () => {
    const queue = new SerialQueue()
    const order: string[] = []

    const first = queue.run(async () => {
      order.push('first')
      throw new Error('boom')
    })
    const second = queue.run(async () => {
      order.push('second')
    })

    await expect(first).rejects.toThrow('boom')
    await second
    expect(order).toEqual(['first', 'second'])
  })

  it('resolves each caller with its own task result, not the previous task\'s', async () => {
    const queue = new SerialQueue()
    const a = queue.run(() => Promise.resolve('a-result'))
    const b = queue.run(() => Promise.resolve('b-result'))
    expect(await a).toBe('a-result')
    expect(await b).toBe('b-result')
  })
})
