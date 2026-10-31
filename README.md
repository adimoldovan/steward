# Steward

Steward is a command center for AI-assisted projects. Each project opens as a single
**workspace** window that brings together everything you'd otherwise juggle across separate
apps — the AI agent's terminal, a shell, a file browser, and a code/text viewer — all rooted
at the project path. On top of that it adds its own instruments: workspace-defined actions
and controls that turn the window from a viewer into a control panel. macOS-only, personal use.

Built with Electron, TypeScript, [Monaco](https://microsoft.github.io/monaco-editor/) and
[xterm.js](https://xtermjs.org). Hand-written DOM, no UI framework.

It replaced a SwiftUI app of the same purpose, which is frozen at tag `steward-native-final` on
branch `steward-native`. Comments in the source cite `Steward/…swift` paths; they resolve there.

## The look: one palette, one file

The window is warm dark neutrals with a single ember accent. **Every colour, font, radius, shadow
and body type size in the renderer is a custom property in `src/renderer/theme.css`**, and no other
stylesheet writes a colour — so a retint is that one file. The standing exception is a glyph size on
an icon, which is sized to the box it sits in rather than to the type scale. The tokens are named for what they are
for (`--bg`, `--bg-sidebar`, `--bg-elevated`, `--fg`, `--fg-muted`, `--border`, `--accent`,
`--fill-hover`, `--fill-selected`) rather than for a control, so a new component has a token to
reach for instead of a hex code to invent.

The accent is spent on one meaning only: focus, selection, or work in flight. It marks the focus
ring, the active tab's top rule, the drag divider under the pointer, the insertion line of a row
drag, the terminal cursor, and every spinner. Nothing decorative uses it.

One colour is decoration on purpose: `--git-logo`, Git's orange muted to sit with
the warm neutrals, on the git badge of a workspace row. It is a brand mark, not a state.

Three things outside CSS read those tokens back through `themeValue`, because each parses colour
itself and understands only a literal: the terminal (all sixteen ANSI slots, `terminalPane.ts`), the
editor (`ensureEditorTheme` in `monaco.ts`, over `vs-dark`), and the markdown preview, whose frame
is its own document and so gets the tokens copied into a `:root` of its own.

The app icon is a fourth, and the one that cannot read the tokens at all: it is a build asset, so it
copies `--bg-sidebar`, `--accent` and `--fg` as hex literals. `cssBundle.test.ts` does not reach it,
so `test/unit/iconSources.test.ts` stands in its place and fails when a retint of `theme.css` leaves
the icon behind.

## The app icon

`assets/icon.svg` is the drawing: a dark tile, a compass star, and the accent on the north point.
`assets/icon-small.svg` is the same icon with the ring, spokes and ticks removed and the star scaled
up by 1.15. At the smallest sizes those thin strokes stop reading as lines and smear into a grey
haze across the star, so the two **16-point** slots of the `.icns` (`icp4`, and `ic11` for retina)
take the simplified drawing and the other eight take the full one. `icp5` is 32 points at 1x — the
same 32 pixels as `ic11` — and takes the full drawing, because the split is by point size, not by
pixel size.

`npm run build:icons` renders both files and writes `icon.png`, `icon.icns` and `icons.lock`. It
needs `rsvg-convert` (`brew install librsvg`) and so is not part of `build`, `package` or `ci`, which
must run on a machine that lacks it. `icons.lock` holds a hash of all four files, and the unit test
compares every one, so neither an SVG edited without a rebuild nor a binary reverted on its own can
pass the suite.

Two rules keep the tile honest. Every shape is drawn inside the clip path, so nothing can reach past
the silhouette. And the border hairline is inset by half its stroke width, because SVG centres a
stroke: drawn on the tile's own edge, half of it falls outside, which is how the icon once rendered
830 pixels wide with a white fringe the Dock does not mask.

Sizes come from three scales: type (`--text-md` 15px for reading, `--font-size` 13px for the UI,
then 12, 11 and 10 for captions), radius (`--radius-sm` for fields and chips, `--radius-md` for rows and buttons,
`--radius-lg` for anything that floats), and two shadows. A collapsible section reads the same
wherever it appears — the sidebar's workspace groups, the changed-files sections and the activity
pane all wear the same small tracked-out heading.

The sidebar collapses, from the title bar's button, from View ▸ Show Sidebar, or with ⌘B. All three
are one setting with one owner: main writes `sidebar-visible.json`, ticks its own menu checkbox, and
echoes the new value to the renderer, which is the only place the collapse is applied — so the
button and the menu can never disagree. The width is remembered separately, so a sidebar that comes
back comes back the size it was. Proved end to end in `test/e2e/sidebarCollapse.spec.ts`.

Each top-level workspace carries an **owner logo**: the avatar of the owner in its `origin` remote,
fetched from that remote's own host (`https://<host>/<owner>.png`), so a GitHub Enterprise workspace
gets its own server's picture. It is one 22px box in both sidebar states — beside the name in the rail,
and left of both the name and the path when the sidebar is open, so the two text lines share one left
edge and the logo hangs to the left of them. A worktree's text lines up under its parent's name rather
than under its parent's logo. Worktrees have no box of their own: the rail already shows them an icon.

The initial fills that box when there is no logo, so the column of names stays aligned whether or not a
workspace is a repository. A workspace with no repository, no recognisable remote, or a host that serves
no such path shows the upper-cased first letter of its name. A failed image load removes the element,
and `:has(.sidebar-logo)` hands the letter back, so there is no state to keep in sync. The renderer also
remembers the URLs that failed, since a 404 is not served from the memory cache the way a 200 is and a
row is rebuilt often — until the network comes back, which clears that memory and lets the next rebuild
try again.

One request per top-level git workspace goes out shortly after launch, to a host taken from a
`.git/config` the user did not necessarily write. Two things bound that. `parse` in
`shared/githubRemoteURL.ts` refuses any host that is not a plain hostname, so a remote cannot smuggle a
`?`, `#` or `\` in and redirect the request somewhere of its choosing — the same guard protects
`Open on GitHub`, which hands its URL to a real browser. And the request carries
`referrerpolicy="no-referrer"`.

For a **remote (OrbStack) workspace** this one request is the exception to "everything that executes runs
in the VM": the remote is read Mac-side, like the branch and PR panes, and the image is fetched Mac-side
too, so the Mac contacts a host named by the VM's project. It is not the account mixing that rule guards
against — a cross-site image carries no credentials, no cookies and now no referrer — but it does leave
the Mac.

The URL carries the launch timestamp, so every app start fetches the avatar afresh rather than reading
Chromium's disk cache — a cache bust, not a revalidation: the stamp makes it a new resource, so there is
no 304. The stamp is fixed for the window's life, so a row rebuild never refetches. Main's side
is memoised by path: `config:changed` fires on every `workspaces.json` write, and re-spawning `git
remote get-url` for every workspace on each one buys nothing. Neither cache is invalidated, which is
the same refresh policy stated twice — a new remote, or a new avatar, appears at the next app start.

The read is **never awaited by the sidebar's first render**. It stats and runs `git` per workspace, and
an untimed `stat` on a dead mount or a VM that isn't up never settles, so awaiting it left the sidebar
with no rows at all and no rejection for a `catch` to see — the hang `configStoreGitRepoHang.test.ts`
exists to pin. It fires after `rebuild()` instead, like every other per-workspace git read in that
view, and the row key carries the logo URL so the late repaint touches only the rows that gained one.

## Home and the settings button

Dividers split the sidebar in three: **Home** at the top, the workspace list in the middle, which is
the only part that scrolls, and a settings button at the bottom. Home is not a state of its own. It is
what the main area shows when no workspace is selected, so it is there at launch, after a click on
Home, and after the selected workspace is removed. The home view is drawn over the workspace columns
rather than in their place, because taking the columns out of the page would kill the file viewer's
webviews.

Home holds an Add Workspace… button (the same flow as File ▸ Add Workspace…), three counts, and
below them two columns: the app-wide settings and the archived worktrees. The counts are what the
sidebar can draw: top-level workspaces, their worktrees, and how many carry the parked mark.
Archived worktrees are not counted. The archived list is where a worktree is unarchived or deleted
for good; it shows the ten most recently archived, and Load More adds ten at a time. View ▸ Show
Archived Worktrees opens Home at it. A settings field saves when it changes — on Return, or when
focus leaves it — and Steward ▸ Settings… (⌘,) opens Home at the settings.

The settings button opens a menu with Workspace Settings… and Steward Settings…, the same
handlers as File ▸ Workspace Settings… and Steward ▸ Settings…. Worktrees Folder… is not in it yet, because that dialog is opened by
main. Proved end to end in `test/e2e/home.spec.ts`.

## Where git worktrees go

A new git worktree lands in `<repo>-worktrees/<name>`, beside the repository, unless File ▸ Worktrees
Folder… names a folder: then it lands in `<folder>/<repo>/<name>`. The folder is one app-wide setting,
kept in `worktrees-folder.json` under `~/.config/steward/`, and a missing or broken file reads as the
default. It is read at each creation, so it moves only new worktrees. A remote workspace ignores it,
because only the bridge path resolves inside the VM (see the symlink under Remote workspaces).
So does a repo that sits directly in the chosen folder, since `<folder>/<repo>` would be the repo itself.
Two repositories with the same folder name share `<folder>/<repo>`, so a worktree name one of them
has used is refused by git in the other.

## Plain worktrees (non-git workspaces)

A **worktree** here is just a `Workspace` with a `parentID`, rooted at a path; because every
session (terminal, files, browser, Claude) is keyed by workspace `id`, a second workspace gets fully
independent sessions for free. For a **git** workspace the sidebar "+" creates a real `git worktree`
in its own directory. For a **non-git** workspace ([f-189](https://app.fizzy.do/6186238/cards/189))
the "+" creates a **plain worktree** instead: a child workspace that *shares the parent's folder* (no
copy, no branch) so you can work on several things in parallel in the same project — each with its own
terminal, open files, browser, and Claude conversation. Plain worktrees are marked `plainWorktree` in
`workspaces.json`, and all the git machinery (`git worktree add`/`remove`, branch/PR/CI detection, the
archive dirty-check) is skipped for them — their shared folder is never touched by git.

A plain worktree doesn't have to sit at the workspace's root. The sheet shows a **Folder** row for a
non-git workspace — the parent's own folder by default, or one inside it, picked or typed — so a
workspace holding many projects (`a8c/projects/test-reports-dashboard`) can open a worktree rooted at the
project you're working on, with its panes, terminal, and file browser starting there. A typed folder that
doesn't exist yet is created; one outside the parent is refused. The row sits above the tabs because it's
orthogonal to the source: a folder-rooted worktree can still be seeded by a prompt or a card. A worktree
with a folder of its own has its own cwd, so it needs none of the Claude session pinning below — that
applies only to the ones that share the parent's folder.

Both kinds go through the same New Worktree sheet ([f-252](https://app.fizzy.do/6186238/cards/252)), so a
plain worktree can be named and seeded from the same sources — blank, an issue or card from the
workspace's tracker, a Linear issue, or a prompt — instead of being quick-created under a random name.
What it drops are the tabs that need a repo: Pull Request and Existing always, and Issues when the
workspace's source is GitHub (a Fizzy board is configured per workspace, so it stays). ⇧-click of the
"+" still skips the sheet for a random-named one, exactly as it does for a repo.

### How Claude sessions stay isolated in a shared folder

Claude Code stores each conversation at `~/.claude/projects/<encoded-cwd>/<sessionUUID>.jsonl`, **keyed
by the working directory**. A plain worktree and its parent share one directory, so the default
`claude --continue` ("resume the most recent session in this cwd") would cross-load conversations
between the independent panes. Symlinking the folder doesn't help — Claude resolves symlinks via
`process.cwd()`, collapsing back to the real path — and macOS has no native bind mount. So instead of
changing the cwd, each pane is pinned to its **own** session id (`main/claudeSpaces.ts` and
`shared/claudeCommand.ts`):

- Each "space" (a plain worktree, or the non-git parent it shares a folder with) is keyed by its
  workspace `id`. Its claude pane launches, from the *real* shared folder, as:

  ```sh
  STEWARD_SPACE_ID='<workspace-id>' claude --settings '<hook-settings.json>' --resume <session-id>
  # ...or --session-id <fresh-uuid> on first run (Claude errors if --session-id names an existing session)
  ```

- A **SessionStart hook** — registered via `--settings`, which is *additive* to the project's own
  `.claude/settings.json` (that still loads, so project config/skills/permissions are unaffected) —
  records the *live* session id back to a per-space sidecar on every session start, including after an
  in-pane `/clear` or `/resume`. So the pinned id never goes stale: the pane always resumes exactly its
  own conversation. Ordinary workspaces and git worktrees (each with a unique cwd) are untouched and
  keep using `claude --continue`.

- Only an unwrapped Claude command is pinned. One that already has `--continue`/`-c`,
  `--resume`/`-r` or `--session-id` runs as written, and a wrapped one (`sv claude`) is not pinned
  either — it keeps its own rules, below. A new worktree copies its parent's settings, so a plain
  worktree of a workspace with a resume flag of its own is not pinned either, and it can resume the
  parent's conversation.

The hook is a single **inline `/bin/sh` pipeline** embedded directly in the settings file (Claude runs
hook commands through a shell, so `$HOME`/`$STEWARD_SPACE_ID`/pipes expand) — so the settings content is
built in one place (`shared/claudeHook.ts`) with no generated script — the sidecar directory is the
only thing interpolated into it, which is why the file is rewritten whenever it no longer matches. Proved end to end in
`test/e2e/claudeSessions.spec.ts`.

### Files it writes

All under `~/.config/steward/claude-sessions/` (alongside `workspaces.json`):

- `hook-settings.json` — the `--settings` file passed to `claude`. Written idempotently, only when the
  on-disk copy differs — which is what repoints it after the config directory moves. Its inline hook reads the payload on stdin, pulls `session_id`,
  and writes it to the sidecar keyed by `$STEWARD_SPACE_ID` (a no-op when that env var is unset, e.g.
  running `claude` by hand in the free shell pane).
- `<workspace-id>/launched` — the marker a wrapped or remote command's `--continue` is decided by
  (see The Claude command, and wrapped ones). Empty; only its existence is read. Removed when the
  workspace settings change its Claude command or remote command, since the new line may read
  another store. A hand edit of `workspaces.json` leaves it.
- `<workspace-id>/live-session` — the per-space sidecar holding that space's current session id. Seeded
  at worktree creation, updated by the hook, and removed when the worktree is permanently deleted. The
  shared transcript store (`~/.claude/projects/…`) is read, never written.

## Workspace groups

Top-level workspaces can be filed into collapsible sidebar groups ([f-249](https://app.fizzy.do/6186238/cards/249)),
like folders in a file browser. A group is nothing but a **name** on the member workspaces (`"group": "Work"`
in `workspaces.json`) — there is no group object, so a group exists exactly as long as some workspace names
it and disappears when the last one leaves. It's set from a row's right-click ▸ Group (an existing group,
None, or New Group…), or by dragging a workspace onto a group's block, which joins it in the same gesture.

A drop takes the group of the nearest row above the insertion line, so dragging can move a workspace
*into* a group but not out of the last one — below the final group there's nothing but that group. Use
right-click ▸ Group ▸ None to leave one.

The group's own header drags too, and moves every member with it — the ones a collapsed group is not
rendering included. A group moves whole and keeps its name, so it can neither join another group nor
come apart inside one: the drop snaps to the nearest boundary between sections, which makes a whole
section behave like a single row — its top half means "before it", its bottom half "after it". A gap
is a whole row wide, so the middle of a section an even number of rows tall is a tie, and it is
broken in the direction the drag is travelling: a drop there moves the group rather than settling it
back where it started. The insertion line is drawn where it snapped rather than under the pointer, so
what you see is where the group lands.

Grouping places a group where its *first* member sits and gathers every later member into it, so
grouping never rewrites the hand-ordered config, and worktrees stay under their parent inside the group.
The header is an ordinary row with a chevron rather than a nested list, which keeps the sidebar on the
single render pass that makes drag-reorder and delete well-defined. Which groups are folded shut is
remembered in `sidebar-state.json` under `~/.config/steward/`, not in the config — a broken or missing
one reads as "nothing collapsed" and never stops the app from starting.

## The worktree details sheet

Resting the pointer on a worktree row for **one second** opens a card beside it holding what the
row has no space for: the worktree's name, its branch, and — when it has a pull request — the
number, the title, the author, the state (`Draft` sits beside `Open` rather than replacing it, since
GitHub reports draftness as a flag on an open PR and not as a fourth state), how many checks passed,
failed and are still running, and every reviewer at their latest verdict, followed by whoever is
still being waited on.

A reviewer asked to review again is one of those waited on, whatever they said before. New commits
and a re-request leave the old review `APPROVED` on GitHub — only a branch rule that dismisses stale
approvals makes it `DISMISSED` — so the open request is the one sign that the approval no longer
stands. The row's approval badge follows the same rule, with one exception: a re-requested change
request still keeps an approval badge off your own PR, because GitHub keeps blocking on it until that
reviewer answers.

**It asks GitHub for nothing.** Everything on it is already in the window — the branch cache, the
discovered PR and the CI poll — so sweeping the pointer down a long sidebar costs no `gh` call at
any speed. The second is there so it never appears by accident on the way past, not to
throttle a request.

Two things the card is deliberately not. It is not an overlay: `isOverlayOpen` gates the workspace
command shortcuts and View ▸ Show Archived Worktrees, and a tooltip that registered there would
disable both for as long as the pointer rested on a row. And it takes no Escape handler, which on top
of a real modal's would swallow the key that modal is waiting for.

The card takes the pointer, so its text can be selected. Leaving the row gives the pointer 300 ms to
reach the card, and the card stays while the pointer is on it. Crossing other worktree rows on the
way does not replace it within those 300 ms. Where the card does not fit beside the row, it opens
below it, or above it at the window's bottom, so it never covers the row under the pointer. A
press on the card gives focus back to the terminal or editor that had it when the card closes. It closes 300 ms after the pointer
leaves both, or at once on one of four explicit closers: selecting a row, opening the row menu,
scrolling the sidebar, and disposing it. A selection dragged past the card's edge does not close
it until the button comes up, and a rebuild does not redraw a card under the pointer, since that
would drop the selection.

The row keeps its own `title` tooltip: in the collapsed rail the name is not drawn at all, so the
tooltip is the only thing identifying the row there, and it is what a screen reader reads. The hover
is delegated from the list rather than bound per row, so there is no per-row listener to leak. What
keeps an open card honest is separate: every sidebar rebuild re-reads it and re-anchors it onto the
row the reconcile just produced — a detached row measures as an all-zero rectangle, which would park
the card in the window's corner — and closes it outright when that worktree has been archived,
removed, folded away or filtered out. While the pointer is on the card or a press on it is held, a
rebuild only closes it when its row has gone. Proved end to end in `test/e2e/worktreeHover.spec.ts`.

## Folding a workspace's worktrees

A workspace with worktrees carries a chevron before its name, and clicking it folds them away. It is
a button of its own, so the row still selects on any other click — the same split the "+" already
uses. A workspace with no worktrees shows no chevron, because there is nothing to fold.

Two rules keep a fold from hiding something that matters. The worktree holding the selection stays on
screen, so the sidebar always has a row for what the panes are showing — the rule a collapsed group
already follows for its members. And when a folded-away worktree rings the attention bell, the
chevron takes the warning colour, since the row that would have carried the mark is not rendered.

Which workspaces are folded lives in `folded-worktrees.json` under `~/.config/steward/`, beside the
groups' `sidebar-state.json` and never in the config: a broken or missing one reads as "nothing
folded". Folding is independent of groups — a grouped workspace folds its worktrees inside its group.
Proved end to end in `test/e2e/worktreeFold.spec.ts`.

## Active, idle and parked workspaces

A workspace is in one of three states. It is **active** when at least one of its panes is running or
it rings the attention bell. It is **idle** when nothing runs. It is **parked** when you set it aside
with the row menu's Park: Park stops it as Set to Idle does and writes `"parked": true` to
`workspaces.json`, so the mark lasts across launches until Unpark clears it. Selecting a parked
workspace starts it like any other and leaves it parked; while it runs it counts as active. Typing
into one of its terminals, or pressing ⏎ to restart one, asks whether to unpark it — once per
selection, so after Keep Parked it does not ask again until the row is selected again. A worktree
of a parked workspace counts as parked too, unless it is active, so its idle worktrees do not keep a
parked workspace on screen. Typing in such a worktree asks to unpark the workspace.

**Every workspace starts idle.** A launch spawns nothing: a workspace starts its sessions when you
select it. A quit is no signal of what you will work on next, and a dozen `claude` and shell startups at
launch cost time for workspaces you may not open that day. The one exception is a worktree made by
Implement or Review in New Worktree (below), which starts so that its Claude can run the command.

The sidebar's filter button opens a checklist of the three states. At each launch Active and Idle are
checked, so parked workspaces are hidden; the choice is not saved. The row holding the selection is
always shown. Drag-reordering works only with all three checked, because a drop resolved against a
filtered list anchors to rows that are not on screen.

⌘Q asks about unsaved editor buffers first — Save (or Save All), Cancel, Don't Save — then drains the
terminals, killing every pty and waiting for its exit. Proved end to end in `test/e2e/restore.spec.ts`,
`park.spec.ts`, `quit.spec.ts` and `idle.spec.ts`.

## The Claude command, and wrapped ones

A workspace runs whatever its settings name, and a workspace that names nothing runs the **app-wide
default** — the Default Claude Command field of `Steward ▸ Settings…`, kept in `claude-command.json` under
`~/.config/steward/`, and `claude` when it is unset or unreadable. It is read at every spawn, so an
edit applies to the next pane rather than the next launch, and the settings sheet shows it as the
placeholder of a workspace's own empty field. It exists for a machine whose repositories are
sandboxed: set `sv claude` once instead of typing it into every workspace.

A **wrapped** command — `sv claude`, or anything else that takes `claude` as an argument rather than
being it — runs Claude as another account. That account's transcript store (`~/.claude/projects/…`)
and Steward's own config directory are unreadable from here, so none of the session pinning above
can work: no `--settings`, no `STEWARD_SPACE_ID`, no session id. A wrapped command gets exactly one
thing added, `--continue`, and it goes after `--` (one is added when the line has none). A leading
`NAME=value` is read as claude's own environment, not as a wrapper, so `FOO=1 claude` is still
pinned, and a flag before the `claude` token is the wrapper's own — `sv -r claude` rebuilds the
sandbox, and that `-r` is not read as `--resume`.

The separator is also the limit on which wrappers this serves: one that forwards what follows `--`
to the command it runs, as `sv` does. An exec-style wrapper that does not eat it — `nice claude`,
`env claude` — would hand `--continue` to Claude as a *prompt*, starting a fresh conversation and
sending it that text. Writing the command out on the workspace is no escape, since it resolves by
the same rule: write the resume flag yourself (`nice claude --continue`), since a line that already
carries one is returned untouched.

A command that names no `claude` token at all — a path, `/opt/homebrew/bin/claude` — is returned
untouched too, so it is never pinned and never continued, and every pane it opens starts a fresh
conversation. That has always been the rule; an app-wide field only makes it easier to reach.

Whether there is anything to continue can't be read from the wrapper's store either, so Steward
records its own launch marker per workspace (`<workspace-id>/launched`, beside the sidecars) and
continues only after a launch the reader typed into — which is why a new worktree starts a fresh conversation
instead of failing with "No conversation found to continue". The marker is written by the first
keystroke typed into the claude pane after the command ran, not by the launch itself: a worktree is
selected, and so launched, the moment it is created, and a pane left without a word holds nothing to
continue. It is still a guess — a pane whose only input was `/exit` marks the workspace too. A plain worktree is the one place a wrapped
command gets nothing — one with a folder of its own included, since the rule is read off the flag
rather than off the path — and neither does the non-git parent it shares a folder with: both depend
on the pin, and an unpinned `--continue` in a shared folder would resume whichever pane there ran
last.

## Start a worktree from an issue or a pull request

An issue row's right-click menu has **Implement in New Worktree**, and a pull request row's has
**Review in New Worktree**. Each one creates the worktree in the background, as Open in New Worktree
in Background does, starts its panes, and sends its Claude a command followed by Enter:
`/implement-and-review-fix-loop <id>` for an issue, where the id is `g-34` for a GitHub issue and
`f-113` for a Fizzy card, and `/read-only-review <number>` for a pull request. Steward ▸ Settings…
changes both commands; they are kept in `start-commands.json` under `~/.config/steward/`, and a blank
field reads as the default.

The command goes only to a worktree the click made. If the worktree is already there, archived
included, the click changes nothing and says so, because the command would land in a conversation
already under way. One case gets through: with an unwrapped local Claude command, a worktree
deleted for good and made again at the same folder resumes that folder's last conversation, and the
command goes there. A wrapped or remote command starts a new conversation instead, because its
launch marker belonged to the deleted worktree. The command waits for Claude's main screen, as a Prompt-tab seed does, so the
keys that answer Claude's folder trust dialog — Enter, ↑, ↓ or `1` — let it through. Any
other key typed into that pane first calls it off. For a wrapped or remote command,
sending it counts as the first keystroke, so the next launch continues that conversation.

## Remote workspaces (OrbStack VMs)

A workspace with a **remote command** set (per-workspace settings, e.g. `orb -m dev-vm`) runs
everything that *executes* inside an OrbStack Linux VM, while the file-based panes stay local:
the workspace path is the OrbStack bridge (`~/OrbStack/<machine>/…`), which the file browser,
editor, diff, and file watcher treat as an ordinary folder. Both terminal panes start the
same way a local workspace's do — a Mac-side login shell at the workspace path, with a line typed
in on its first output — and only the typed line differs: the claude pane gets the prefixed
`claude`, so `claude` runs in the VM against the VM's own `~/.claude` (separate account, history,
and memory), and the shell pane gets the prefix with the VM's own login shell, which leaves an
interactive VM shell at the project.

The **external CLIs run there too** (f-243): every `gh` and `fizzy` call made on the workspace's
behalf — the issues pane, the cards pane, the PRs pane, CI status, per-worktree PR detection — goes
through one runner (`main/cli.ts`), and a remote workspace prefixes all of them.
One rule, no per-tool judgement. It matters most for `gh`, which discovers the repo from the git
remote in the bridge directory: unprefixed, it queried the *personal* repo's API with the *work*
token on every pane refresh — the exact account mixing remote workspaces exist to prevent. The
prerequisite is that the tool is installed and authenticated **inside the VM**; a missing `fizzy`
there reads as the pane's ordinary "is the CLI installed?" empty state. The extra hop costs ~50ms
per call and no Mac CPU, so it doesn't change the spawn budget f-227 set.

Everything that crosses over is rooted at the *translated* VM path (`~/OrbStack/<machine>/srv/app`
→ `/srv/app`), because the bridge path doesn't exist inside the VM — and because `orb` ignores the
caller's working directory entirely: it starts in the VM user's home whatever the Mac-side cwd is,
even when that cwd is the bridge path into the same VM. So both panes launch as
`<prefix> sh -c 'cd <vm-path> && exec …'` rather than bare, and command buttons and `gh` `cd` the
same way. Built for keeping two Claude/GitHub identities fully apart (work Mac, personal VM).

That rule lives in one place, `shared/remoteShell.ts`, whose `vmCommand` is called by the claude
pane, the workspace command runner, and the CLI reader. The shell pane is the one caller that does
not use it — its non-bridge fallback has to stay the prefix alone, or `${SHELL}` would expand on the
Mac.

### Worktrees need one symlink inside the VM

Git worktrees work for remote workspaces (f-244), with a one-time setup step. `git worktree add`
runs Mac-side — it makes no network call, and the Mac-side diff/branch/PR panes have to be able to
read the result — but it records **absolute paths** in two files: the worktree's `.git` (`gitdir: …`)
and the repo's `.git/worktrees/<name>/gitdir`. Created Mac-side those hold the bridge path, which
doesn't exist inside the VM; created VM-side they'd hold the VM path, which doesn't exist on the Mac.
One absolute path can't serve both namespaces — so instead the Mac's path is made valid inside the VM:

```sh
sudo mkdir -p /Users/<user>/OrbStack
sudo ln -sfn / /Users/<user>/OrbStack/<machine>
```

`/Users/adi/OrbStack/dev-vm/home/adi/…` then resolves inside the VM to the same file, and both sides
read and write one worktree with no flags and no repository extension (verified with git 2.39.5 in
the VM and 2.50.1 on the Mac). It's a plain symlink: no mount, no performance cost. `git worktree add
--relative-paths` was the obvious alternative and doesn't work — it sets an
`extensions.relativeWorktrees` repository extension that git before 2.48 refuses *the whole repository*
over, and Debian bookworm ships 2.39.5.

Steward doesn't create the symlink (it's root-owned inside the VM, and a `sudo` spawned from the app
has no terminal to ask for a password on). It checks for it instead: creating a worktree of a remote
workspace first probes whether the Mac-side path resolves in the VM, and if it doesn't, the creation
is refused with the two commands above — pre-filled with that workspace's user and machine — rather
than leaving a worktree that looks fine on the Mac and is dead in every VM pane. The check is
create-time only: rebuilding the VM drops the symlink and silently breaks the worktrees that already
exist (VM-side git reports "not a git repository"), so re-run the `ln -s` after an `orb delete`.

The app-wide default Claude command is a Mac-side setting, so a remote workspace never takes it: a
wrapper like `sv` lives on this machine, not in the VM, and the pane would die on `exec: sv: not
found` at every open. A remote workspace with no command of its own runs the plain `claude`.

Deliberate limits: auto-pull is disabled for remote workspaces (it would run Mac-side git, with the
Mac's credentials, against the VM's repo over the bridge), the branch menu's Fetch/Pull/Push still run
Mac-side git (push/pull from the VM shell instead), plain worktrees (the non-git "+", above) stay off —
they share their parent's folder and depend on Claude session pinning, which a prefixed command drops,
so each pane's `--continue` would resume whichever conversation in that folder ran last.

Claude's session store lives in the VM, so the Mac cannot see whether there is a conversation to
resume. A remote claude pane uses the same launch marker as a wrapped command (see The Claude
command, and wrapped ones): after you type into it once, the next launch adds `--continue` inside
the VM. The marker outlives an `orb delete`, and a keystroke after a launch that failed still
makes one, so a pane can print "No conversation found to continue" at every launch. When it does,
press ↑ in the pane, delete `--continue` from the line, and press ⏎. Do not type `claude` there:
the pane is a Mac shell, so that runs the Mac's Claude against the VM's project.

**The plain-worktree limit is enforced in the config reader**, because a hand-written
`workspaces.json` can pair the two in either direction and neither pairing fails visibly. A workspace
that is both `plainWorktree` and remote silently drops its pin, as above. A plain worktree *of* a
remote parent is worse: the child holds no prefix of its own, so its panes run unprefixed, in the
parent's bridge folder, under the Mac's Claude and `gh` identities against the VM's project — the
exact account mixing this whole section exists to prevent. `parseConfig` refuses both, naming the
workspace. Git worktrees of a remote parent are unaffected (f-244, above): they have a folder of
their own and need no pin.

## Markdown preview

The preview beside the markdown editor renders HTML from
[markdown-it](https://github.com/markdown-it/markdown-it), the parser VS Code uses, into a
**sandboxed `srcdoc` iframe** with no `allow-scripts`. It is one document rather than a view per
block, which is what buys a selection that spans the whole file: drag across it, ⌘A, and a ⌘C that
puts HTML on the clipboard so pasting into another editor keeps the formatting.

A markdown file is untrusted input — you clone a repo and open its README — so the interesting part is
what the rendered document is *not* allowed to do. Four things are worth knowing:

- **Raw HTML in a document is rendered**, so a README's `<details>` block behaves like it does on
  GitHub. What makes that safe is two independent layers, the same pair GitHub uses: GitHub's tag
  filter escapes dangerous tags (`script`, `iframe`, `style`, …), and the frame carries a
  `default-src 'none'; script-src 'none'` policy on top of a `sandbox` with no `allow-scripts` — so
  script is dead even if a tag slipped past the filter, and the document can't open a connection, a
  frame, or a font. `img-src` does allow `https:`, a deliberate hole so a README's build badges
  render; a remote image URL is all a document can leak.
- **The pane never navigates.** A policy governs neither where a page may go nor `form-action`, and
  the tag filter doesn't strip `<meta http-equiv="refresh">` — so a document could otherwise replace
  the preview with a live remote page inside the app window. The parent window therefore routes every
  click itself and *denies by default*: only a click the reader made goes anywhere — an in-page
  anchor scrolls, a web link goes to the browser, a link to a project file opens as a tab. Main
  cancels every subframe request except the PDF preview's, and an `about:` URL makes no request, so
  the view puts the document back after one loads.
- **Local images are served by the app**, through a `steward-markdown:` scheme handler in main,
  because the frame cannot read `file:` subresources and the usual workaround would mean granting it
  read access to most of the disk.
- **Nothing outside the workspace is reachable.** The handler serves only image files under the
  workspace root, and link routing applies the same bound — so neither `![](../../../../etc/passwd)`
  nor `[fix me](/Users/me/.ssh/config)` resolves to anything.

A ```` ```mermaid ```` block is drawn as a diagram by [Mermaid](https://mermaid.js.org), in the parent
window, because the frame runs no script. Its SVG goes through the same rewrite as the rest of the document,
so Mermaid runs with plain SVG labels: HTML labels live in `<foreignObject>`, which the rewrite removes. The
rewrite also removes every `<style>`, and a diagram gets its own back only when that CSS cannot fetch. A block
that does not parse stays as code.

This is the one place a document's content is parsed and laid out in the app's own window rather than in the
frame. Mermaid's `strict` mode and the window's `script-src 'self'` are what keep a Mermaid bug from running a
README's script beside the preload bridge, so that policy must not loosen. Layout blocks the window, so
`maxTextSize` and `maxEdges` are cut down, and a document's `%%{init}%%` cannot raise them. While a diagram is
drawn, its CSS is live in the app's document, whose policy allows `https:` images: a `themeCSS` with a `url(` can
make one request from there, the same leak a remote badge already is.

Proved end to end in `test/e2e/markdownPreview.spec.ts`: a document that tries
`<meta http-equiv="refresh">` does not navigate the pane, and a path-traversal image renders nothing.

## The Activity log

Every git and CLI command Steward runs for a workspace is added to a log file at
`~/.config/steward/activity/<folder>-<hash>.log`, one file per workspace folder. The Activity pane, at the
bottom of the file viewer column, shows that file with its path, so a failure can be copied, or read
after a relaunch. Each entry holds the start time, the outcome, the duration, the whole command line and
up to 4 KB of output.

The output can hold file contents and issue text, so the folder is readable by its owner only. URL
credentials are redacted before anything is written. A clean run with the same command and output as
the last clean run of that command is not written again, so the file watcher's `git status` does not
flood the log. A file past 2 MiB is cut back to its newest 1 MiB. Archiving a git worktree deletes its
file, and each launch deletes every file unwritten for 30 days, which catches removed workspaces and
moved folders. A plain worktree's file is shared with its folder, so only the 30 days remove it.

## Terminal mouse behavior

Mouse reporting stays on, so a mouse-aware program running in a pane — Claude Code, `vim` with
`set mouse=a`, `tmux`, `htop`, `less` — gets its clicks and drags. That takes the drag away from text
selection, so **hold ⌥ and drag to select** through such a program
(`macOptionClickForcesSelection`), and a selection is copied to the clipboard as you make it — no ⌘C
needed. A plain shell needs no modifier. Scroll wheel goes to the program either way.

A pane keeps its scrollback across a respawn, so a fresh shell replays the modes the dead session
turned on — mouse reporting among them, and the reader's next click would then type an escape
sequence into a new prompt. A pane restarted in place replays nothing and has the same problem,
since its terminal is the one the dead session was setting those modes on. A respawn therefore
writes them back off, between whatever came before and the new session's first line.
`src/main/terminalModes.ts` holds the sequence, says what each part of it is for, and names the
three things it does not get right.

The mouse behaviour is proved end to end in `test/e2e/mouse.spec.ts`. The reset sequence is held to
a real terminal in `test/unit/main/terminalModes.test.ts`, since nothing else can say whether those
bytes work.
