import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { runCli } from './tasksCli.ts'

// The app installs this file as `<tasks folder>/bin/steward`, so the folder is two levels up from
// the script. An agent that runs as another account then needs no environment variable.
const dir = process.env.STEWARD_TASKS_DIR || dirname(dirname(realpathSync(process.argv[1]!)))
const result = runCli(process.argv.slice(2), dir)
if (result.out !== '') console.log(result.out)
if (result.err !== '') console.error(result.err)
process.exitCode = result.code
