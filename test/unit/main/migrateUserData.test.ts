import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { migrateUserData } from '../../../src/main/migrateUserData.ts'

function appData(): string {
  return mkdtempSync(join(tmpdir(), 'steward-migrate-'))
}

describe('migrateUserData', () => {
  it('moves the StewardX profile and its browser partition to the new name', () => {
    const root = appData()
    mkdirSync(join(root, 'StewardX', 'Partitions', 'stewardx-browser'), { recursive: true })
    writeFileSync(join(root, 'StewardX', 'Partitions', 'stewardx-browser', 'History'), 'h')

    migrateUserData(join(root, 'Steward'))

    expect(readFileSync(join(root, 'Steward', 'Partitions', 'steward-browser', 'History'), 'utf8')).toBe('h')
  })

  it('replaces the empty folder getPath has already made', () => {
    const root = appData()
    mkdirSync(join(root, 'StewardX'))
    writeFileSync(join(root, 'StewardX', 'Preferences'), 'p')
    mkdirSync(join(root, 'Steward'))

    migrateUserData(join(root, 'Steward'))

    expect(readFileSync(join(root, 'Steward', 'Preferences'), 'utf8')).toBe('p')
  })

  it('maps the dev build to its own old folder', () => {
    const root = appData()
    mkdirSync(join(root, 'StewardX Dev'))
    writeFileSync(join(root, 'StewardX Dev', 'Preferences'), 'p')

    migrateUserData(join(root, 'Steward Dev'))

    expect(readFileSync(join(root, 'Steward Dev', 'Preferences'), 'utf8')).toBe('p')
  })

  it('leaves both folders alone once the new one exists', () => {
    const root = appData()
    mkdirSync(join(root, 'StewardX'))
    writeFileSync(join(root, 'StewardX', 'Preferences'), 'old')
    mkdirSync(join(root, 'Steward'))
    writeFileSync(join(root, 'Steward', 'Preferences'), 'new')

    migrateUserData(join(root, 'Steward'))

    expect(readFileSync(join(root, 'Steward', 'Preferences'), 'utf8')).toBe('new')
    expect(readFileSync(join(root, 'StewardX', 'Preferences'), 'utf8')).toBe('old')
  })
})
