import { singleQuoted } from './shellQuoting.ts'

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

/**
 * The `--settings` JSON registering the SessionStart hook that records the live session id back
 * into a space's sidecar. Ported from `Steward/Terminal/ClaudeSpaceStore.swift:150`, with
 * `STEWARD_SPACE_ID` renamed to `STEWARDX_SPACE_ID`.
 *
 * `root` is the sidecar root the caller reads from, baked in here rather than rebuilt from `$HOME`:
 * StewardX's config directory has an env override, and a hook writing somewhere else than the
 * launcher reads would pin a session id nobody ever sees again (survey §8.6).
 *
 * The `tr ',{}' '\n\n\n'` split is load-bearing: without it, `grep -oE` would match the UUID
 * inside `transcript_path` and pin the wrong conversation (survey §8.7).
 */
export function hookSettings(root: string): string {
  const command = [
    '[ -n "$STEWARDX_SPACE_ID" ] || exit 0;',
    `d=${singleQuoted(root)}"/$STEWARDX_SPACE_ID";`,
    'mkdir -p "$d";',
    String.raw`sid=$(tr ',{}' '\n\n\n' | grep session_id | grep -oE '${UUID}' | head -1);`,
    '[ -n "$sid" ] && printf %s "$sid" > "$d/live-session";',
    'exit 0',
  ].join(' ')
  return JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } })
}
