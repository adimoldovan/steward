import { homedir } from 'node:os'
import { join } from 'node:path'

/** The app's config directory. `STEWARD_CONFIG_DIR` overrides it, which is how the tests get one. */
export function configDir(): string {
  return process.env.STEWARD_CONFIG_DIR || join(homedir(), '.config', 'steward')
}
