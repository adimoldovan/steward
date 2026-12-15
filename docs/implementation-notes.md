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

Mermaid draws in the app's `document.body` before the SVG reaches the frame, so for that moment the
diagram's CSS is live in the app's window, where an `https:` image may load. A document must
therefore never put text into that CSS: `themeCSS`, `fontFamily`, `altFontFamily` and
`themeVariables` are on Mermaid's `secure` list (`src/renderer/mermaid.ts`), so `%%{init}%%` and
front matter cannot set them. A document cannot recolour a diagram.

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

## Worktree status

The sidebar shows what Claude does from its OSC 7501 status reports, not from the output. An OSC
sequence is a hidden command to the terminal. The Claude docs say the protocol exists but do not
give its format, so this is what Claude Code 2.1.319 sends:

```text
ESC ] 7501 ; ? BEL                                      Claude asks at startup
ESC ] 7501 ; ? BEL                                      SessionManager answers
ESC ] 7501 ; state=working:app=claude-code BEL          or blocked, done, idle
```

Claude reports nothing until it gets the answer. `SessionManager` answers from the main process, so
a pane that no view shows still gets it. A report can also carry `kind=`, `progress=` and base64
`title=`, which Steward does not read. It treats every `blocked` as a need for attention.

A report can carry base64 `msg=`: the question Claude asks, or a note on what it does. The worktree
hover card shows it while the row has a mark. It is terminal output, so `programStatus.ts` removes
control characters and text-direction overrides and cuts it at 2048 characters, and the card draws it as text.

A report with `id=` is about one background task, not the session, so Steward ignores it. Any other
session state, such as `clear` when Claude quits or `error` when a turn fails, removes the mark.

| Report | Sidebar |
|---|---|
| `working` | The row's icon, logo or letter box pulses. With Reduce Motion on, it gets an accent outline instead |
| `blocked` | Yellow name. It stays when you select the workspace |
| `done` | The running colour, through its own `name-done` style. It does not appear on the foreground workspace, and it clears when a workspace comes to the foreground. A workspace is not in the foreground while Steward's window is out of focus |
| `idle` | As if nothing ran |

**Do not look for the bell byte instead.** Claude ends each title update with it, so a bell check
turns a workspace yellow when work starts. A Claude Code older than 2.1.295 reports nothing, and its
row shows only that a pane runs. Inside tmux, Claude asks tmux instead of Steward, so it reports
nothing either.

The idle sweep does not stop a blocked workspace. A Claude that crashes sends no `clear`, and the
pane's login shell keeps the pty open, so its mark stays until the pane restarts or a new Claude
reports.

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

## Tasks

Two programs read and write `tasks.db`: the app's main process and the `steward` command line tool
(`src/cli/`), which agents run. Both go through `src/main/tasksStore.ts`.

- **The tasks folder** holds `tasks.db` and `bin/steward`. It is the config directory, or the Tasks
  Folder setting (`tasks-folder.json`, read by `tasksFolder` in `configStore.ts`). The setting exists
  for agents that run as another account and cannot read the config directory. It is the one thing
  Steward keeps outside the config directory, and only when the user asks. Nothing moves the tasks
  when the setting changes.
- **The tool reads nothing but the tasks folder.** It finds the folder from its own path, so it needs
  no environment variable. It cannot read `workspaces.json`, so the app copies each workspace's and
  worktree's real folder, with the id and name of its top-level workspace, into the `projects` table
  (`projectRows`, `syncProjects`). `prepareTasks` in `ipc.ts` does that, and installs the tool, at
  launch, after each write of the workspace list, and after a change of the setting.
- **The tool is installed with a rename**, so a symlink left at `bin/steward` is replaced and not
  followed. Steward sets no file mode on the database: the shared folder grants the other account
  access itself, through an inherited ACL set before Steward first writes there (SQLite makes the
  file writable by its owner only, so a group on the folder is not enough, and a file made before
  the ACL does not get it). A world-writable database would let any account write tasks
  that an agent later reads.
- **Links in the tasks folder are refused.** The other account can write to the folder, and a link
  there would send the app's writes, with the user's rights, to its target. Steward opens `tasks.db`
  without following a link, then compares the path SQLite opened with the expected one before the
  first statement, so a link swapped in between is refused too (`openDatabase`). Steward also
  refuses a hard link or a named pipe at `tasks.db` and at SQLite's `-journal`, `-wal` and `-shm`
  files beside it, but not one swapped in after the check. Steward never turns WAL on, but the mode is
  stored in `tasks.db`, so the other account can. Ownership is not checked: either account may have
  made the files. `bin` is refused when it is a link, but a link swapped in after that check is
  followed, and the tool lands at `steward` in its target.
- **One statement per call.** Each call opens the file, runs one statement and closes it. SQLite's
  file lock keeps two writers apart. The Tasks page sends only the fields its form changed, so it
  does not write back a value that the tool changed during an edit.
- **Rollback journal, not WAL.** WAL needs shared memory, which a folder shared into a VM does not
  give. The journal is a file beside the database, so a writer needs write access to the folder.
- **The lock wait is synchronous.** `DatabaseSync` blocks its thread. The app waits 250 ms
  (`setBusyTimeout` in `main.ts`) and the tool waits 3 s. A failed call rejects, and the Tasks page
  shows the message on the page.
- **A task's worktree is `task-s-<id>`.** It goes through the issue flow (`kind: 'issue'`), and
  `issueIDForWorktree` turns the name into the `s-<id>` that is typed into Claude. Only digits from
  the name reach the terminal; the task's text never does.
- **Ids are never used again** (`AUTOINCREMENT`): `s-12` in an old commit message must keep its
  meaning.

## Owner logo

Each top-level git workspace fetches `https://<host>/<owner>.png` from its `origin` remote, a host
named by a `.git/config` the user may not have written. `parse` in `shared/githubRemoteURL.ts`
refuses any host that is not a plain hostname, so a remote cannot smuggle in a `?`, `#` or `\` to
redirect the request. The same guard protects `Open on GitHub`. The request carries
`referrerpolicy="no-referrer"`.

The sidebar must never await the read of the remote URL: it stats and runs `git` per workspace, and an untimed
`stat` on a dead mount or a stopped VM never settles (`configStoreGitRepoHang.test.ts`).
