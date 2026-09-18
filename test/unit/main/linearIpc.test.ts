import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { wireLinear } from '../../../src/main/linearIpc.ts'
import { LINEAR_KEY_FILE, saveLinearKey } from '../../../src/main/linearKeyStore.ts'
import type { KeyEncryption } from '../../../src/main/linearKeyStore.ts'
import { fakeSafeStorage } from '../helpers/fakeSafeStorage.ts'

vi.mock('electron', () => ({ safeStorage: {} }))

const KEY = 'lin_api_SHEETCANARY_41c7'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stewardx-linear-ipc-'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

function response(body: unknown): Response {
  return { status: 200, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) } as unknown as Response
}

const ISSUE = {
  identifier: 'ENG-42',
  number: 42,
  title: 'Fix login',
  url: 'https://linear.app/acme/issue/ENG-42',
  branchName: 'adi/eng-42-fix-login',
  state: { type: 'started' },
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

function wired(encryption: KeyEncryption = fakeSafeStorage(), fetchImpl: FetchFn = async () => response({ data: { issue: ISSUE } })) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const fetchFn = vi.fn(fetchImpl)
  wireLinear({
    options: { encryption, directory, fetchFn: fetchFn as unknown as typeof fetch },
    handle: (channel, handler) => handlers.set(channel, handler),
  })
  const call = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(handlers.get(channel)!(...args))
  return { call, fetchFn, handlers }
}

describe('linear:keyStatus', () => {
  it('is notConfigured with no key, configured after a save, and denied for a key this build cannot read', async () => {
    const { call } = wired()
    expect(await call('linear:keyStatus')).toBe('notConfigured')
    expect(await call('linear:saveKey', KEY)).toBe(true)
    expect(await call('linear:keyStatus')).toBe('configured')

    const otherBuild = wired(fakeSafeStorage('other-build:'))
    expect(await otherBuild.call('linear:keyStatus')).toBe('denied')
  })

  it('is denied when the key file cannot be read', async () => {
    await mkdir(join(directory, LINEAR_KEY_FILE))
    expect(await wired().call('linear:keyStatus')).toBe('denied')
  })
})

describe('linear:saveKey', () => {
  it('reports a failed store as false', async () => {
    const { call } = wired(fakeSafeStorage('fake-enc:', false))
    expect(await call('linear:saveKey', KEY)).toBe(false)
    expect(await call('linear:keyStatus')).toBe('notConfigured')
  })

  it('refuses a blank key without touching a stored one', async () => {
    const { call } = wired()
    expect(await call('linear:saveKey', KEY)).toBe(true)
    expect(await call('linear:saveKey', '')).toBe(false)
    expect(await call('linear:saveKey', '  \n ')).toBe(false)
    expect(await call('linear:keyStatus')).toBe('configured')
  })

  it('stores nothing for a non-string key', async () => {
    const { call } = wired()
    expect(await call('linear:saveKey', { key: KEY })).toBe(false)
    expect(await call('linear:saveKey')).toBe(false)
    expect(await call('linear:keyStatus')).toBe('notConfigured')
  })
})

describe('linear:lookUp', () => {
  it('resolves an issue to its title and the worktree name derived from its branch name', async () => {
    const encryption = fakeSafeStorage()
    const { call, fetchFn } = wired(encryption)
    await saveLinearKey(KEY, { encryption, directory })
    expect(await call('linear:lookUp', ' eng-42 ')).toEqual({ status: 'ok', title: 'Fix login', worktreeName: 'eng-42-fix-login' })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect((fetchFn.mock.calls[0]![1]!.headers as Record<string, string>)['Authorization']).toBe(KEY)
  })

  it("falls back to the issue's lower-cased identifier with no usable branch name", async () => {
    const encryption = fakeSafeStorage()
    const { call } = wired(encryption, async () => response({ data: { issue: { ...ISSUE, branchName: null } } }))
    await saveLinearKey(KEY, { encryption, directory })
    expect(await call('linear:lookUp', 'ENG-42')).toEqual({ status: 'ok', title: 'Fix login', worktreeName: 'eng-42' })
  })

  it.each([
    ['not found', { data: { issue: null } }, 'No Linear issue ENG-42 found.'],
    ['an API error', { errors: [{ message: 'Authentication required' }] }, 'Authentication required'],
    ['a malformed body', '<html>502</html>', "Couldn't read the response from Linear."],
  ])('shows %s as unavailable with its message', async (_label, body, message) => {
    const encryption = fakeSafeStorage()
    const { call } = wired(encryption, async () => response(body))
    await saveLinearKey(KEY, { encryption, directory })
    expect(await call('linear:lookUp', 'ENG-42')).toEqual({ status: 'unavailable', message })
  })

  it('sends no request with no key set', async () => {
    const { call, fetchFn } = wired()
    expect(await call('linear:lookUp', 'ENG-42')).toEqual({ status: 'unavailable', message: 'No Linear API key set.' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sends no request with a key this build cannot read', async () => {
    await saveLinearKey(KEY, { encryption: fakeSafeStorage('other-build:'), directory })
    const { call, fetchFn } = wired()
    expect(await call('linear:lookUp', 'ENG-42')).toEqual({ status: 'unavailable', message: 'macOS denied access to the stored Linear key.' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sends no request for an identifier that is not a Linear issue ID, even with a key set', async () => {
    const encryption = fakeSafeStorage()
    const { call, fetchFn } = wired(encryption)
    await saveLinearKey(KEY, { encryption, directory })
    for (const identifier of ['', 'ENG', 'ENG-', 'ENG-12a', 'EN G-1', 'ENG-١٢', '../ENG-1', 42, null, { id: 'ENG-1' }]) {
      expect(await call('linear:lookUp', identifier)).toBeNull()
    }
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('keeps the key out of every result, including a transport failure that names it', async () => {
    const encryption = fakeSafeStorage()
    const results: unknown[] = []
    for (const respond of [
      async () => response({ data: { issue: ISSUE } }),
      async () => response({ errors: [{ message: 'nope' }] }),
      async () => {
        throw new Error(`Authorization ${KEY} rejected`)
      },
    ] satisfies FetchFn[]) {
      const { call } = wired(encryption, respond)
      results.push(await call('linear:saveKey', KEY), await call('linear:keyStatus'), await call('linear:lookUp', 'ENG-42'))
    }
    const printed = inspect(results, { depth: null, maxStringLength: null })
    expect(printed).toContain('Fix login')
    expect(printed).not.toContain(KEY)
  })

  it('offers no channel that returns the key', () => {
    expect([...wired().handlers.keys()].sort()).toEqual(['linear:keyStatus', 'linear:lookUp', 'linear:saveKey'])
  })
})
