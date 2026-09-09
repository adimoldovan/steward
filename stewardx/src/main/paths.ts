import { homedir } from 'node:os'
import { join } from 'node:path'

/** StewardX's own config directory. Never Steward's — see the rewrite design doc. */
export function configDir(): string {
  return process.env.STEWARDX_CONFIG_DIR || join(homedir(), '.config', 'stewardx')
}

/** The frozen Swift app's config directory. Read-only until Phase 5 forks a copy. */
export function stewardConfigDir(): string {
  return process.env.STEWARDX_STEWARD_CONFIG_DIR || join(homedir(), '.config', 'steward')
}
