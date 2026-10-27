import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { encodeProjectPath } from '../shared/claudeCommand.ts'
import { hookSettings } from '../shared/claudeHook.ts'
import { configDir } from './paths.ts'

/**
 * The filesystem half of Claude session pinning. Sidecars live under StewardX's own
 * config directory; Claude Code's transcript store under `~/.claude/projects/` is read, never
 * written.
 */

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

// Resolved per call, not once: the env overrides that make this testable can change between calls.
function root(): string {
  return join(configDir(), 'claude-sessions')
}

/** Rejects anything that could escape `root()` via `join` — a hand-edited config's `id` is untrusted. */
function isValidSpaceID(id: string): boolean {
  return id !== '' && id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\') && !id.includes('\0')
}

function sidecarDir(id: string): string {
  if (!isValidSpaceID(id)) throw new Error(`invalid space id: ${JSON.stringify(id)}`)
  return join(root(), id)
}

function sidecarFile(id: string): string {
  return join(sidecarDir(id), 'live-session')
}

function launchedFile(id: string): string {
  return join(sidecarDir(id), 'launched')
}

function settingsFile(): string {
  return join(root(), 'hook-settings.json')
}

function projectDir(cwd: string): string {
  return join(homedir(), '.claude', 'projects', encodeProjectPath(cwd))
}

/** Whether `id` is a registered space. Sidecar existence is the whole predicate. */
export function hasSpace(id: string): boolean {
  try {
    return existsSync(sidecarFile(id))
  } catch {
    return false
  }
}

/** The session id this space should resume, or null when the sidecar is unreadable or not a UUID. */
export function liveSessionID(id: string): string | null {
  let raw: string
  try {
    raw = readFileSync(sidecarFile(id), 'utf8')
  } catch {
    return null
  }
  const trimmed = raw.trim()
  return UUID_PATTERN.test(trimmed) ? trimmed : null
}

/** Register `id` as a space, overwriting any existing id. Best-effort: a failed write just costs a fresh session. */
export function seedSpace(id: string, sessionID: string): void {
  try {
    mkdirSync(sidecarDir(id), { recursive: true })
    writeFileSync(sidecarFile(id), sessionID, 'utf8')
  } catch {
    // Best-effort.
  }
}

/**
 * Drop `id`'s sidecar directory, so the space stops resuming a session it no longer owns. The undo
 * of `seedSpace`: the creation rollback when a child loses the race to be added, and the permanent
 * delete of a plain worktree. Best-effort. The directory also holds the `launched` marker, which a
 * git-backed worktree may have too, and that goes with it. Claude Code's own transcript store under `~/.claude/projects/` is never touched — the
 * conversation outlives the pinning.
 */
export function removeSpace(id: string): void {
  try {
    rmSync(sidecarDir(id), { recursive: true, force: true })
  } catch {
    // Best-effort: a sidecar that can't be removed only costs a stale resume id for a dead space.
  }
}

/** Seed only when the sidecar is absent, so a live id the hook recorded is never clobbered. */
export function ensureSpace(id: string, sessionID: string): void {
  if (hasSpace(id)) return
  seedSpace(id, sessionID)
}

/**
 * Materialize the `--settings` file the launch command references, and return its path — or null
 * when the write fails, so the caller launches pinned but without live-id tracking rather than
 * pointing `--settings` at a missing file.
 */
export function installHook(): string | null {
  const path = settingsFile()
  const content = hookSettings(root())
  try {
    mkdirSync(root(), { recursive: true })
    if (readFileSync(path, 'utf8') === content) return path
  } catch {
    // Absent or unreadable: fall through and write it.
  }
  try {
    writeFileSync(path, content, 'utf8')
    return path
  } catch {
    return null
  }
}

/**
 * Forget the launch, for a workspace whose command or remote changed: the marker says a
 * conversation exists in the store the old line read, which need not be the one the new line reads.
 */
export function clearLaunched(id: string): void {
  try {
    rmSync(launchedFile(id), { force: true })
  } catch {
    // Best-effort: a marker that can't be removed only costs one failed `--continue`.
  }
}

/**
 * Whether the reader has typed into this workspace's claude pane after a wrapped or remote line
 * ran (`SessionManager.typed`). It stands in for `hasStoredSession` when the transcript store
 * cannot be read from here: a wrapper's (`sv claude`) belongs to another account, and a remote
 * workspace's lives in the VM — which is also why a rebuilt VM still reads as launched.
 *
 * ponytail: the mark is made by the reader's first keystroke in the claude pane after the line ran
 * (`SessionManager.typed`), which is a guess at a conversation, not proof of one — a lone `/exit`
 * still marks, and the next launch's `--continue` then prints "No conversation found to continue".
 * The line is typed into a login shell that outlives it, so the pane is still there to run the
 * command again. Nothing on this side of the sandbox or the VM can see the conversation itself;
 * the upgrade path is a hook that writes back from inside the wrapper, which needs a config
 * directory both accounts can reach, or a transcript check run in the VM through `orb`.
 */
export function hasLaunched(id: string): boolean {
  try {
    return existsSync(launchedFile(id))
  } catch {
    return false
  }
}

/**
 * Record that the reader typed into this workspace's claude pane after a wrapped or remote line
 * ran. Best-effort, like `seedSpace`.
 */
export function markLaunched(id: string): void {
  try {
    mkdirSync(sidecarDir(id), { recursive: true })
    writeFileSync(launchedFile(id), '', 'utf8')
  } catch {
    // Best-effort: a marker that can't be written only costs a `--continue` at the next launch.
  }
}

/** Whether Claude Code holds a transcript for this exact session under `cwd`. */
export function hasTranscript(cwd: string, sessionID: string): boolean {
  return existsSync(join(projectDir(cwd), `${sessionID}.jsonl`))
}

/**
 * The session id of the most recently modified transcript under `cwd` — the conversation
 * `claude --continue` would resume there — or null when there is none. Only a `*.jsonl` whose stem
 * is a UUID counts, because the id has to be one `--resume`/`--session-id` accepts. Ported from
 * `ClaudeSessionStore.mostRecentSessionID`: adopting the current conversation is
 * what stops pinning a newly shared parent from abandoning the chat it was already resuming.
 */
export function mostRecentSessionID(cwd: string): string | null {
  const dir = projectDir(cwd)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  let newest: { id: string; modified: number } | null = null
  for (const entry of entries) {
    const id = entry.endsWith('.jsonl') ? entry.slice(0, -'.jsonl'.length) : ''
    if (!UUID_PATTERN.test(id)) continue
    let modified: number
    try {
      modified = statSync(join(dir, entry)).mtimeMs
    } catch {
      continue
    }
    if (newest === null || modified > newest.modified) newest = { id, modified }
  }
  return newest === null ? null : newest.id
}

/** Whether Claude Code holds any transcript for `cwd` — the `--continue` test. */
export function hasStoredSession(cwd: string): boolean {
  try {
    return readdirSync(projectDir(cwd)).some((entry) => entry.endsWith('.jsonl'))
  } catch {
    return false
  }
}
