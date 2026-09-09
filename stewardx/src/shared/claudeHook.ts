/**
 * The `--settings` JSON registering the SessionStart hook that records the live session id back
 * into a space's sidecar — a fixed, path-free constant. Ported from
 * `Steward/Terminal/ClaudeSpaceStore.swift:150` with two substitutions: `STEWARD_SPACE_ID` →
 * `STEWARDX_SPACE_ID`, and `.config/steward/claude-sessions` → `.config/stewardx/claude-sessions`.
 *
 * The `tr ',{}' '\n\n\n'` split is load-bearing: without it, `grep -oE` would match the UUID
 * inside `transcript_path` and pin the wrong conversation (survey §8.7).
 */
export const HOOK_SETTINGS = String.raw`{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"[ -n \"$STEWARDX_SPACE_ID\" ] || exit 0; d=\"$HOME/.config/stewardx/claude-sessions/$STEWARDX_SPACE_ID\"; mkdir -p \"$d\"; sid=$(tr ',{}' '\\n\\n\\n' | grep session_id | grep -oE '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}' | head -1); [ -n \"$sid\" ] && printf %s \"$sid\" > \"$d/live-session\"; exit 0"}]}]}}`
