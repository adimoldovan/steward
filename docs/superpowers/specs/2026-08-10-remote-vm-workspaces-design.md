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

In `WorkspaceSession.init`, when the workspace is remote the base command
becomes `"<remoteCommand> <base>"` (base = `claudeCommand ?? "claude"`) and is
passed through the **existing** provider unchanged:
`ClaudeSessionStore.resolveClaudeCommand` already returns any command whose
first token isn't exactly `claude` verbatim, so the prefixed command bypasses
the Mac-side `~/.claude/projects` lookup for free — no explicit skip needed.
No `--continue`/`--resume` flags are added; the user resumes with `/resume`
in-pane (accepted in Phase 0).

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

`/Users/<user>/OrbStack/<machine>/<vmPath>` → `/<vmPath>`

(The input is the *expanded* path — `TerminalController` tilde-expands `path`
at init, and `Workspace.expandedPath` does the same — never the literal `~`
form.) One pure static helper (unit-tested string surgery, alongside
`rootedCommand`), applied only when the workspace is remote. The controller's
stored `path` must stay the bridge path (it's also the spawn cwd), so the
translated root arrives via a separate injection point — an init parameter or
transform closure — not by rewriting `path`. Commands then run in the VM
because they're typed into the VM shell.

### 5. Gate the automatic git machinery

Two behaviors fire automatically for any workspace whose path looks like a
git repo — which a bridge path does (`.git` resolves over the bridge) — and
both would run **Mac-side git with the Mac's credentials against the personal
remote**:

- **Auto-pull-on-activate** (`AutoPullCoordinator`, default on): hard-gate it
  off for remote workspaces — not just a default the user can flip, since a
  work-identity network call to the personal remote on every activation is
  exactly the mixing this feature exists to prevent.
- **The worktree "+"** (sidebar button and shift-click shortcut, gated today
  on `isGitRepository`): disable for remote workspaces. This covers both the
  plain-worktree case (`ClaudeSpaceStore`'s pinning hook passes a Mac-side
  `--settings` path that doesn't exist in the VM) and the git-worktree case
  (Mac-side `git worktree add` on the bridge, untested; also f-104 prompt
  seeding would launch the Mac's claude), and sidesteps the question of
  whether a child inherits `remoteCommand`.

The manual branch-header Fetch/Pull/Push menu stays: it's user-initiated and
explicit. Known limitation, documented: it runs Mac-side git, so it uses the
Mac's credentials (it will typically just fail for a private personal remote
— push/pull from the VM shell instead).

### 6. Explicitly out of scope

- **Worktrees on remote workspaces** (both kinds) — gated off above; defer
  until wanted.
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
  applied; `resolveClaudeCommand` passes the prefixed command through
  verbatim); `runInWorkspaceRoot` root selection for remote vs local
  workspaces; auto-pull gate off for remote workspaces.
- Manual: the Phase 0 table, re-run once against a workspace configured via
  the new field instead of hand-set commands. Plus one new row: click a
  workspace command button immediately after Restart — the queued command
  rides tty type-ahead behind the `orb` prefix and must execute in the VM
  shell (and safely no-op if `orb` fails, since the `cd` to a `/home/...`
  path fails Mac-side).
