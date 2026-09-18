import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { saveLinearKey, LINEAR_KEY_FILE } from '../../../src/main/linearKeyStore.ts'
import { lookUpLinearIssue } from '../../../src/main/linearLookup.ts'
import { fakeSafeStorage } from '../helpers/fakeSafeStorage.ts'

vi.mock('electron', () => ({ safeStorage: {} }))

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'stewardx-linear-lookup-'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

const fetchMustNotRun = (() => {
  throw new Error('a request was sent without a readable key')
}) as unknown as typeof fetch

describe('lookUpLinearIssue', () => {
  it('sends no request when no key is set', async () => {
    const fetchFn = vi.fn(fetchMustNotRun)
    const result = await lookUpLinearIssue('ENG-1', { encryption: fakeSafeStorage(), directory, fetchFn })
    expect(result).toEqual({ status: 'unavailable', message: 'No Linear API key set.' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sends no request when the stored key cannot be read', async () => {
    await saveLinearKey('lin_api_other_build', { encryption: fakeSafeStorage('other-build:'), directory })
    const fetchFn = vi.fn(fetchMustNotRun)
    const result = await lookUpLinearIssue('ENG-1', { encryption: fakeSafeStorage(), directory, fetchFn })
    expect(result).toEqual({ status: 'unavailable', message: 'macOS denied access to the stored Linear key.' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('sends no request when the key file is unreadable', async () => {
    await mkdir(join(directory, LINEAR_KEY_FILE))
    const fetchFn = vi.fn(fetchMustNotRun)
    const result = await lookUpLinearIssue('ENG-1', { encryption: fakeSafeStorage(), directory, fetchFn })
    expect(result).toEqual({ status: 'unavailable', message: 'macOS denied access to the stored Linear key.' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('reads the issue with the stored key', async () => {
    const encryption = fakeSafeStorage()
    await saveLinearKey('lin_api_lookup', { encryption, directory })
    const fetchFn = vi.fn(async () => ({ text: async () => JSON.stringify({ data: { issue: null } }) }) as unknown as Response)
    const result = await lookUpLinearIssue('eng-7', { encryption, directory, fetchFn })
    expect(result).toEqual({ status: 'notFound', message: 'No Linear issue ENG-7 found.' })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const init = (fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>)['Authorization']).toBe('lin_api_lookup')
  })
})
