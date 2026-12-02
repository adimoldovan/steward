import type { SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { vi, type Mock } from 'vitest'
import type { Spawn } from '../../../src/main/externalApps.ts'

export interface FakeChild extends EventEmitter {
  readonly stdout: EventEmitter
  readonly stderr: EventEmitter
  readonly kill: Mock
}

export interface SpawnCall {
  file: string
  args: string[]
  options: SpawnOptions
}

export function fakeChild(): FakeChild {
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() })
}

/**
 * A `Spawn` that records each call. The first call returns `child`, made up front so a test can
 * hold it before the code under test spawns; each later call returns a new child. `children`
 * lists every child returned, in order.
 */
export function fakeSpawn(): { spawn: Spawn; calls: SpawnCall[]; child: FakeChild; children: FakeChild[] } {
  const child = fakeChild()
  const calls: SpawnCall[] = []
  const children: FakeChild[] = []
  const spawn = ((file: string, args: readonly string[], options: SpawnOptions) => {
    calls.push({ file, args: [...args], options })
    const next = children.length === 0 ? child : fakeChild()
    children.push(next)
    return next as unknown as ReturnType<Spawn>
  }) as Spawn
  return { spawn, calls, child, children }
}
