import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** The hand-written fixture both specs launch against — see its own comments for the cases it covers. */
export const fixturesDir = join(here, 'fixtures')

export interface LaunchedApp {
  app: ElectronApplication
  window: Page
  /** Closes the app and removes the per-run config directory. */
  close(): Promise<void>
}

/**
 * Launches StewardX against the shared fixture, isolated from the real
 * `~/.config/steward/` and `~/.config/stewardx/` on this machine.
 */
export async function launchApp(): Promise<LaunchedApp> {
  const configDir = mkdtempSync(join(tmpdir(), 'stewardx-e2e-'))
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      STEWARDX_STEWARD_CONFIG_DIR: fixturesDir,
      STEWARDX_CONFIG_DIR: configDir,
    },
  })
  const window = await app.firstWindow()
  return {
    app,
    window,
    close: async () => {
      await app.close()
      rmSync(configDir, { recursive: true, force: true })
    },
  }
}
