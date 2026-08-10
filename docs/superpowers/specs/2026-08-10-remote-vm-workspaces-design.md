# Remote VM workspaces (OrbStack) — design

**Date:** 2026-08-10
**Status:** Phase 0 validated by hand; Phase 1 not started

## Problem

Two Claude accounts — work and personal — must never mix: separate auth, usage,
history, and memory. Both must be usable from Steward on one Mac. Personal
projects should, as far as practical, not run on the work machine directly.

## Decision

Personal projects live in an **isolated OrbStack Linux machine** (`dev-vm`,
Debian). Claude, git, and gh are installed and authenticated *inside* the VM
with the personal accounts. Steward stays a local-filesystem app: a remote
workspace's `path` is the OrbStack file bridge
(`~/OrbStack/dev-vm/home/adi/code/<repo>`), and anything that *executes* goes
through `orb -m dev-vm`, which translates the Mac cwd to the matching VM path.

Alternatives rejected:

- **Per-workspace `CLAUDE_CONFIG_DIR`** — separates Claude accounts but runs
  personal code on the Mac with shared OS state; weaker boundary than wanted.
- **Two macOS users** — strong boundary, but all-day fast-user-switching
  friction.
- **Second physical machine + SSH** — strongest boundary, but Steward's file
  browser, editor, diff, and git panes are hard-wired to the local filesystem;
  supporting it means an app-wide FS abstraction (weeks) or dead panes.

## Isolation properties (verified in Phase 0)

- VM has its own `~/.claude` (Linux credential file, no macOS Keychain):
  credentials, transcripts, memory, usage all stay in the VM.
- The machine runs with OrbStack's **Isolate** flag: no `/mnt/mac`, no host
  network access, no `mac` commands — the VM (and the personal-account Claude
  in it) cannot read work files.
- The reverse bridge (`~/OrbStack/dev-vm/...`) still works with Isolate on, so
  Steward's panes keep working.
- git identity, SSH key, and `gh` auth in the VM are the personal accounts;
  the Mac's `gh`/git config is never consulted by anything running in the VM.
- Known limits, accepted: the VM disk image is still a file on the work Mac
  (readable by MDM/scanners); the VM shares the Mac's network/VPN; Isolate is
  a reversible setting, guarding against accidental mixing, not an adversary.

## Phase 0 results (all pass, 2026-08-10)

| Check | Result |
|---|---|
| `/mnt/mac` gone with Isolate on; `~/OrbStack` bridge still works | pass |
| `orb` cwd translation from a `~/OrbStack` path (`orb pwd` → VM path) | pass |
| Claude pane via workspace `claudeCommand = "orb -m dev-vm claude"` | pass, personal account |
| File browser / editor / save over the bridge | pass |
| **FSEvents fire for VM-side changes** (agent edits show up unprompted) | pass — no polling fallback needed |
| Mac-side `git status` / diff pane speed on the bridge path | fast |
| Steward restart → fresh claude, manual `/resume` in-pane | acceptable |
| Pane Restart button respawns through `orb` | pass |

## Phase 1 — first-class support in Steward

Everything below rides on one fact: both panes are *local login shells*, and
"remote" only means the text typed into them. `TerminalController.spawn()` is
untouched.

### 1. `Workspace.remoteCommand: String?`

New optional field (same pattern as `claudeCommand`), e.g. `"orb -m dev-vm"`.
Nil for every existing workspace — no migration. Editable in workspace
settings next to the claude command field. A workspace with a non-nil,
non-blank `remoteCommand` is a *remote workspace*.

### 2. Claude pane

In `WorkspaceSession.init`, when the workspace is remote the command provider
returns `"<remoteCommand> <base>"` (base = `claudeCommand ?? "claude"`) and
**skips `ClaudeSessionStore.resolveClaudeCommand` entirely** — its
`~/.claude/projects` lookup reads the Mac's store, which is meaningless for a
VM session. No `--continue`/`--resume` flags are added; the user resumes with
`/resume` in-pane (accepted in Phase 0).

### 3. Shell pane

The shell controller for a remote workspace gets a command provider returning
`remoteCommand` — the local login shell starts, then `orb -m dev-vm` is typed
into it, landing the user in a VM shell at the translated cwd. (Free feature:
`TerminalController` already supports a command provider on any pane.)

Trade-off, accepted: the pane is an `orb` session *inside* a local shell —
exiting the VM shell drops to the Mac shell rather than ending the pane.

### 4. Workspace command buttons

`runInWorkspaceRoot` wraps commands as
`( cd '<workspaceRoot>' && <cmd> )`. Inside a VM shell the Mac bridge path
doesn't exist, so for a remote workspace the root must be translated:

`~/OrbStack/<machine>/<vmPath>` → `/<vmPath>`

One pure static helper (unit-tested string surgery, alongside
`rootedCommand`), applied only when the workspace is remote. Commands then run
in the VM because they're typed into the VM shell — no other change.

### 5. Explicitly out of scope

- **Plain worktrees on remote workspaces** — `ClaudeSpaceStore`'s session-pinning
  hook passes a Mac-side `--settings` path that doesn't exist in the VM.
  Disable the "+" for plain worktrees on remote workspaces rather than ship a
  broken combination.
- **Git worktrees on remote workspaces** — `git worktree add` would run
  Mac-side git against the bridge; untested. Defer until wanted.
- **`gh`-backed panes (PRs/CI/issues)** — they run the Mac's `gh` with the
  Mac's auth. They already work or don't based on the Mac's gh account; per-
  workspace gh identity is a separate concern. Users can disable the panes
  per workspace today.
- **Generalized SSH remotes** — `remoteCommand` is a free-form prefix, so
  `ssh -t host` *may* work, but only the OrbStack path is designed for or
  tested (a plain ssh target has no file bridge, so the panes would be dead).

### Error handling

- `orb` missing / VM deleted: the typed command fails visibly in the pane with
  the shell's own error — same behavior as a bad `claudeCommand` today. No new
  error surface.
- VM stopped: `orb` auto-starts the machine; first spawn is just slower.

### Testing

- Unit: the path-translation helper (bridge path → VM path, non-bridge paths
  unchanged); command-provider composition for remote workspaces (prefix
  applied, `ClaudeSessionStore` bypassed); `runInWorkspaceRoot` root selection
  for remote vs local workspaces.
- Manual: the Phase 0 table, re-run once against a workspace configured via
  the new field instead of hand-set commands.
