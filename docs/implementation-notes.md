# Implementation notes

Designs that span many files, so no single file's comments explain them.

## Markdown preview security

A markdown file is untrusted input: you clone a repo and open its README. The preview renders
markdown-it output into a **sandboxed `srcdoc` iframe** with no `allow-scripts`.

- **Raw HTML renders**, behind two independent layers: a tag filter escapes dangerous tags
  (`script`, `iframe`, `style`, …), and the frame has `default-src 'none'; script-src 'none'`.
  `img-src` allows `https:` on purpose, for badges; a remote image URL is all a document can leak.
- **The pane never navigates.** CSP does not govern navigation, and the filter keeps
  `<meta http-equiv="refresh">`. So the parent routes every click and denies by default. Main cancels
  every subframe request except the PDF preview's, and the view puts the document back after an
  `about:` load.
- **Local images come from a `steward-markdown:` scheme handler** in main. It serves only image files
  under the workspace root, and link routing applies the same bound.

Mermaid runs in the **app's own window**, because the frame runs no script. Mermaid's `strict` mode
and the window's `script-src 'self'` are what stop a Mermaid bug from running a README's script next
to the preload bridge, so that policy must not loosen. Its SVG goes through the same rewrite as the
document, which removes `<foreignObject>` (so labels are plain SVG) and every `<style>` that can
fetch. `maxTextSize` and `maxEdges` are cut down, and `%%{init}%%` cannot raise them.

## Claude sessions

### Pinning in a shared folder

Claude Code keys conversations by working directory
(`~/.claude/projects/<encoded-cwd>/<sessionUUID>.jsonl`). A plain worktree shares its parent's
folder, so `claude --continue` would cross-load conversations. A symlink does not help (Claude
resolves it) and macOS has no bind mount. So each pane in a shared folder is pinned to its own
session id (`main/claudeSpaces.ts`, `shared/claudeCommand.ts`):

```sh
STEWARD_SPACE_ID='<workspace-id>' claude --settings '<hook-settings.json>' --resume <session-id>
# or --session-id <fresh-uuid> on first run
```

A SessionStart hook, passed with `--settings` (additive to the project's own settings), writes the
live session id to a per-space sidecar on every session start, so `/clear` and `/resume` keep it
current. The hook is one inline `/bin/sh` pipeline built in `shared/claudeHook.ts`; the sidecar
directory is its only interpolated value, so the file is rewritten whenever it no longer matches.

Only an unwrapped command without its own `--continue`/`-c`, `--resume`/`-r` or `--session-id` is
pinned. Workspaces with a unique cwd keep plain `claude --continue`.

### Wrapped commands

A wrapped command (`sv claude`) runs Claude as another account, whose transcript store and Steward's
config directory are unreadable from here, so pinning cannot work. It gets one addition:
`--continue`, after `--`. A leading `NAME=value` is claude's environment, not a wrapper. A flag before
the `claude` token belongs to the wrapper (`sv -r claude`). An exec-style wrapper (`nice claude`)
would read `--continue` after `--` as a prompt, so the user writes the flag themselves; a line that
already has one is left alone, as is one with no `claude` token.

Whether there is anything to continue is unreadable too, so Steward writes a launch marker,
`<workspace-id>/launched`. **The first keystroke in the claude pane writes it**, not the launch: a
worktree launches the moment it is created, and an untouched pane has nothing to continue. Changing
the Claude or remote command in the workspace settings removes it.

A plain worktree, and the non-git parent it shares a folder with, get nothing added to a wrapped
command: both depend on the pin, and an unpinned `--continue` in a shared folder resumes whichever
pane ran last.

### Files

Under `~/.config/steward/claude-sessions/`:

- `hook-settings.json` — the `--settings` file. Written only when the on-disk copy differs.
- `<workspace-id>/launched` — the launch marker. Empty; only its existence is read.
- `<workspace-id>/live-session` — the space's current session id. Removed when the worktree is
  deleted for good.

`~/.claude/projects/…` is read, never written.

## Remote workspaces

Everything that executes runs in the VM; files stay Mac-side through the bridge
(`~/OrbStack/<machine>/…`). Every `gh` and `fizzy` call goes through `main/cli.ts`, which prefixes it
for a remote workspace — unprefixed, `gh` once queried the personal repo with the work token.

`orb` ignores the caller's cwd, and the bridge path does not exist in the VM. So every command is
rooted at the translated VM path, as `<prefix> sh -c 'cd <vm-path> && exec …'`. `vmCommand` in
`shared/remoteShell.ts` holds that rule. The shell pane does not use it: its fallback must stay the
bare prefix, or `${SHELL}` would expand on the Mac.

The owner-logo fetch (below) also runs Mac-side for a remote workspace.

### The clipboard

A program in the VM has no Mac pasteboard, so it copies with OSC 52. Claude Code does this for its
own mouse selection, and vim and tmux can be set up to. `onClipboardWrite` in `renderer/terminalPane.ts` takes
the write on every pane, local or remote. So any output can set the clipboard while the window has
focus, including a file from a cloned repository that you `cat`. Without focus, Chromium refuses the
write and only `console.warn` sees it. Ghostty, kitty and WezTerm accept OSC 52 writes too. A read is
never answered, and an OSC 52 in replayed output is dropped.

### The worktree symlink

`git worktree add` runs Mac-side and records absolute bridge paths, which do not exist in the VM. The
symlink `/Users/<user>/OrbStack/<machine> → /` inside the VM makes the Mac path valid there.
`--relative-paths` does not work: it sets a repository extension that git before 2.48 refuses, and
Debian bookworm ships 2.39.5. Steward cannot create the symlink (root-owned, no terminal for `sudo`),
so worktree creation probes for it and refuses with the commands. The probe is create-time only.

### Deliberate limits

- No app-wide default Claude command: a wrapper like `sv` lives on the Mac.
- No auto-pull: it would run Mac-side git, with the Mac's credentials, against the VM's repo.
- The branch menu's Fetch, Pull and Push run Mac-side git, for the same reason as auto-pull.
- No plain worktrees: they depend on session pinning, which a prefixed command drops. `parseConfig`
  refuses both pairings (a remote plain worktree, and a plain worktree of a remote parent), because a
  hand-written `workspaces.json` can produce either and neither fails visibly. The second is worse:
  the child has no prefix, so it runs under the Mac's Claude and `gh` identities against the VM's
  project.

## Owner logo

Each top-level git workspace fetches `https://<host>/<owner>.png` from its `origin` remote, a host
named by a `.git/config` the user may not have written. `parse` in `shared/githubRemoteURL.ts`
refuses any host that is not a plain hostname, so a remote cannot smuggle in a `?`, `#` or `\` to
redirect the request. The same guard protects `Open on GitHub`. The request carries
`referrerpolicy="no-referrer"`.

The sidebar must never await the read of the remote URL: it stats and runs `git` per workspace, and an untimed
`stat` on a dead mount or a stopped VM never settles (`configStoreGitRepoHang.test.ts`).
