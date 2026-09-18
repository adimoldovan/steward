# Steward

## Rewrite in progress

Steward is being rewritten as StewardX, an Electron/TypeScript app in `stewardx/`. See
`docs/superpowers/specs/2026-09-08-stewardx-rewrite-design.md` for the design. The rewrite
lands on `main`, one phase at a time; branch `steward-native` holds the frozen Swift
snapshot at `0e7b4eb`.

Steward is a command center for AI-assisted projects. Each project opens as a single
**workspace** window that brings together everything you'd otherwise juggle across separate
apps — the AI agent's terminal, a shell, a file browser, and a code/text viewer — all rooted
at the project path. On top of that it adds its own instruments: workspace-defined actions
and controls that turn the window from a viewer into a control panel. macOS-only, personal use.

Built with SwiftUI + [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm).

## Known issues

- **No horizontal scroll in the code editor when word-wrap is off** ([#69](https://github.com/adimoldovan/steward/issues/69)) — an unfixed one-line upstream bug in CodeEditTextView 0.12.1 keeps the text view from growing past the viewport, so long lines can't be scrolled to. Fix deferred (would need a dependency fork); see the issue for details.
- **Code folding is disabled** — stock CodeEditSourceEditor 0.15.2's fold calculator crashes when the document grows *while it's mid-walk*. Both panes bind it to a buffer that can grow after the first walk: `DiffPane` replaces its whole text on every git refresh, and `EditorPane` takes external reloads (an agent rewriting the open file) and live typing. Mounting the editor only after load (`FilePreviewPane` shows a spinner until then) fixed the empty→full *launch* race but not these later growths (crash `Steward-2026-07-28-204703`), so both panes install `NoLineFoldProvider` and hide the ribbon. Reproducers in `EditorFoldCalculatorTests`.

## Plain worktrees (non-git workspaces)

A **worktree** in Steward is just a `Workspace` with a `parentID`, rooted at a path; because every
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
plain worktree can be named and seeded from the same sources — blank, a card, a Linear issue, or a prompt —
instead of being quick-created under a random name. What it drops are the tabs that need a repo: Pull
Request and Existing always, and Issues when the workspace's source is GitHub (a Fizzy board is configured
per workspace, so it stays). ⇧-click of the "+" still skips the sheet for a random-named one, exactly as
it does for a repo.

### How Claude sessions stay isolated in a shared folder

Claude Code stores each conversation at `~/.claude/projects/<encoded-cwd>/<sessionUUID>.jsonl`, **keyed
by the working directory**. A plain worktree and its parent share one directory, so the default
`claude --continue` ("resume the most recent session in this cwd") would cross-load conversations
between the independent panes. Symlinking the folder doesn't help — Claude resolves symlinks via
`process.cwd()`, collapsing back to the real path — and macOS has no native bind mount. So instead of
changing the cwd, Steward pins each pane to its **own** session id (see `ClaudeSpaceStore` and
`ClaudeSessionStore.resolveClaudeCommand`):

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

The hook is a single **inline `/bin/sh` pipeline** embedded directly in the settings file (Claude runs
hook commands through a shell, so `$HOME`/`$STEWARD_SPACE_ID`/pipes expand) — so the settings content is
a fixed, path-free constant (`ClaudeSpaceStore.hookSettings`) with no generated script.

### Files it writes

All under `~/.config/steward/claude-sessions/` (alongside `workspaces.json`):

- `hook-settings.json` — the `--settings` file passed to `claude`. A fixed constant, written idempotently
  (only when the on-disk copy differs). Its inline hook reads the payload on stdin, pulls `session_id`,
  and writes it to the sidecar keyed by `$STEWARD_SPACE_ID` (a no-op when that env var is unset, e.g.
  running `claude` by hand in the free shell pane).
- `<workspace-id>/live-session` — the per-space sidecar holding that space's current session id. Seeded
  at worktree creation, updated by the hook, and removed when the worktree is permanently deleted. The
  shared transcript store (`~/.claude/projects/…`) is never touched by Steward.

## Workspace groups

Top-level workspaces can be filed into collapsible sidebar groups ([f-249](https://app.fizzy.do/6186238/cards/249)),
like folders in a file browser. A group is nothing but a **name** on the member workspaces (`"group": "Work"`
in `workspaces.json`) — there is no group object, so a group exists exactly as long as some workspace names
it and disappears when the last one leaves. It's set from a row's right-click ▸ Group (an existing group,
None, or New Group…), or by dragging a workspace onto a group's block, which joins it in the same gesture.

A drop takes the group of the nearest row above the insertion line, so dragging can move a workspace
*into* a group but not out of the last one — below the final group there's nothing but that group. Use
right-click ▸ Group ▸ None to leave one.

`WorkspaceGrouping` places a group where its *first* member sits and gathers every later member into it, so
grouping never rewrites the hand-ordered config, and worktrees stay under their parent inside the group.
The header is an ordinary row with a chevron, not a native collapsible `Section` — for the reasons the
changed-files pane documents (a `.badge` breaks a sidebar section's disclosure outright), and because it
keeps the sidebar on the single `ForEach` that makes drag-reorder and delete well-defined. Which groups are
folded shut is remembered in `UserDefaults`, not in the config.

## Restoring active workspaces

A workspace is **active** when at least one of its panes is running — the same state that colors its
sidebar row and, together with the attention bell and the current selection, drives the active-only
filter. That set is remembered in `UserDefaults` (`steward.activeWorkspaces`, rewritten whenever a
workspace starts or stops running, so a crash doesn't lose it) and re-spawned at the next launch, so
you come back to what you were working in instead of hunting for it in a long list of cold rows. The
restore walks the config order and spawns one workspace per second: each session starts a `claude` and
a login shell, and a dozen node startups at once would stall the launch. It restores sessions, not the
selection — a restored workspace runs in the background exactly like one left behind by a workspace
switch. Each workspace is looked up again at its turn, so one deleted or archived during the minute the
restore takes is skipped rather than coming back as a session with no row.

Keying it on *running* rather than merely *opened* has two consequences:

- A session you sent to idle, or that the idle sweep reclaimed, is not restarted. With idle eviction
  enabled (`idleEviction`, off by default) that also means a workspace the sweep judged idle leaves the
  remembered set, so a long-running app can come back to fewer workspaces than it was opened with.
- A workspace whose spawn fails — a path on an unmounted volume, a VM that isn't up — never enters the
  running set, so it is dropped. Nothing reports this; the row simply stays cold.

Two rules stop a bad moment from erasing the set. Saving is suspended while the restore walks its list:
each spawn would otherwise rewrite the whole set from the few running so far, and a quit mid-restore
would come back with only those — so the restore writes once itself when it finishes, recording
anything that changed meanwhile. And a run that opens no session at all writes nothing, since otherwise
a `workspaces.json` with a typo — which loads as an empty list rather than clobbering the file — would
cost the remembered workspaces on top of the typo.

Restore spawns sessions that may never be looked at — as worktree creation does — which is why
`TerminalController` starts its terminal view at a real size instead of `.zero`: SwiftTerm reads the
pty's initial `cols`/`rows` off that frame and clamps them to 2×1, and with no layout pass to correct it
the pane's `claude` would wrap every line at two columns.

**StewardX keeps the same set in a file.** `active-workspaces.json` under `~/.config/stewardx/` holds
the running ids, rewritten whenever that set changes, and main starts them one second apart once the
first window has loaded. ⌘Q asks about unsaved editor buffers first — Save (or Save All), Cancel,
Don’t Save — then drains the terminals, killing every pty and waiting for its exit; saving is
suspended before the drain, so those exits cannot shrink the saved set. The idle sweep and Set to
Idle stop a session instead of evicting it, so its scrollback is still there at the next select.
Proved end to end in `stewardx/e2e/restore.spec.ts`, `quit.spec.ts` and `idle.spec.ts`.

StewardX adds a third way out of the set to the two above. The restore reads the config again at
each workspace's turn, so a read that fails at that moment skips the workspace with no retry, and
the record written at the end no longer holds it. One transient read failure therefore forgets the
workspace for every later launch, and nothing reports it.

## Remote workspaces (OrbStack VMs)

A workspace with a **remote command** set (per-workspace settings, e.g. `orb -m dev-vm`) runs
everything that *executes* inside an OrbStack Linux VM, while the file-based panes stay local:
the workspace path is the OrbStack bridge (`~/OrbStack/<machine>/…`), which the file browser,
editor, diff, and FSEvents watcher treat as an ordinary folder. Both terminal panes start the
same way a local workspace's do — a Mac-side login shell at the workspace path, with a line typed
in on its first output — and only the typed line differs: the claude pane gets the prefixed
`claude`, so `claude` runs in the VM against the VM's own `~/.claude` (separate account, history,
and memory), and the shell pane gets the prefix with the VM's own login shell, which leaves an
interactive VM shell at the project.

The **external CLIs run there too** (f-243): every `gh` and `fizzy` call Steward makes on the
workspace's behalf — the issues pane, the cards pane, the PRs pane, CI status, per-worktree PR
detection — goes through one runner (`LoginShellCLI`), and a remote workspace prefixes all of them.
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
`<prefix> sh -c 'cd <vm-path> && exec …'` rather than bare (`RemoteShell` builds that line, shared
by the panes and the CLI runner), and command buttons and `gh` `cd` the same way.
Built for keeping two Claude/GitHub identities fully apart (work Mac, personal VM).

**StewardX keeps the same one place**: `shared/remoteShell.ts`, whose `vmCommand` is the port of
`RemoteShell.command` and is called by the claude pane, the workspace command runner, and the CLI
reader. The shell pane is the one caller that does not use it — its non-bridge fallback has to stay
the prefix alone, or `${SHELL}` would expand on the Mac.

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

Deliberate limits: auto-pull is disabled for remote workspaces (it would run Mac-side git, with the
Mac's credentials, against the VM's repo over the bridge), the branch menu's Fetch/Pull/Push still run
Mac-side git (push/pull from the VM shell instead), plain worktrees (the non-git "+", above) stay off —
they share their parent's folder and depend on Claude session pinning, which a prefixed command drops,
so each spawn would open a fresh conversation with no way back to the last one — and there is no
auto-resume, since Claude's session store lives in the VM: use `/resume` in-pane.

**StewardX enforces the plain-worktree limit in the config reader**, because a hand-written
`workspaces.json` can pair the two in either direction and neither pairing fails visibly. A workspace
that is both `plainWorktree` and remote silently drops its pin, as above. A plain worktree *of* a
remote parent is worse: the child holds no prefix of its own, so its panes run unprefixed, in the
parent's bridge folder, under the Mac's Claude and `gh` identities against the VM's project — the
exact account mixing this whole section exists to prevent. `parseConfig` refuses both, naming the
workspace. Git worktrees of a remote parent are unaffected (f-244, above): they have a folder of
their own and need no pin.

## Tests

The project (generated from `project.yml` via [XcodeGen](https://github.com/yonaskolb/XcodeGen)) has two test schemes:

- **`Steward`** — runs the unit tests (`StewardTests`) only. This is the default; nothing pops up.
- **`StewardUITests`** — runs the XCUITest UI tests (`StewardUITests`). macOS UI tests can't run headless: they launch the real app window, so it will appear on screen while they run.

Run the unit tests (the usual case):

```sh
xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation
```

Run the UI tests only:

```sh
xcodebuild test -scheme StewardUITests -destination 'platform=macOS' -skipPackagePluginValidation
```

Run everything (unit + UI) — two invocations, since `xcodebuild` takes one scheme at a time:

```sh
xcodebuild test -scheme Steward -destination 'platform=macOS' -skipPackagePluginValidation
xcodebuild test -scheme StewardUITests -destination 'platform=macOS' -skipPackagePluginValidation
```

`-skipPackagePluginValidation` is required because CodeEditSourceEditor bundles a SwiftLint build plugin. After editing `project.yml`, run `xcodegen generate`.

## Vendored dependency: CodeEditTextView

`Packages/CodeEditTextView` is a local, patched copy of [CodeEditTextView](https://github.com/CodeEditApp/CodeEditTextView) 0.12.1 (upstream commit `d7ac3f11f22ec2e820187acce8f3a3fb7aa8ddec`, so the vendored files can be diffed against that exact base). Steward pulls CodeEditTextView in transitively through CodeEditSourceEditor; because the local package shares its package identity, SPM resolves it in place of the remote 0.12.1. The package carries two small patches. The first is a one-line fix to the word-wrap typesetter ([f-132](https://app.fizzy.do/6186238/cards/132)): upstream drew each wrapped fragment past its own range, so the next visual row's leading word appeared duplicated, clipped, at the end of the current row. The second clamps `TextLine.prepareForDisplay`'s substring range to the storage bounds (crash `Steward-2026-07-28-114552`): Steward's per-file editor model (f-190) re-binds one long-lived, shared `NSTextStorage` to a freshly-mounted layout manager on every file switch, and a full-buffer disk reload landing during that remount can leave a line's stored range briefly past the shortened storage — `attributedSubstring(from:)` then threw an uncaught `NSRangeException` mid-layout (SIGTRAP). The clamp typesets the (possibly short) valid substring instead; the manager re-lays out once ranges re-sync. That patch also makes `TextLine`'s init `public` so `EditorLineRangeClampTests` can reproduce the out-of-bounds call directly. When bumping CodeEditSourceEditor, check whether both fixes have shipped upstream and drop this vendored package if so.

## Markdown preview

The preview beside the markdown editor is a **`WKWebView`** rendering HTML from
[cmark-gfm](https://github.com/swiftlang/swift-cmark), the reference GitHub-flavored-markdown parser
— not a native view tree. It used to be MarkdownUI, and the reason it isn't
([f-206](https://app.fizzy.do/6186238/cards/206)) is selection: MarkdownUI drew every block into its own
SwiftUI `Text` (one per *cell* in a table), and a SwiftUI selection never spans two views, so you could
only ever select one paragraph at a time. A web view is a single document, which is how VS Code's
preview works and what it buys: drag across the whole file, ⌘A, and a ⌘C that puts HTML on the
pasteboard so pasting into another editor keeps the formatting.

A markdown file is untrusted input — you clone a repo and open its README — so the interesting part is
what the rendered document is *not* allowed to do. Four things are worth knowing:

- **Raw HTML in a document is rendered**, so a README's `<details>` block behaves like it does on
  GitHub. What makes that safe is two independent layers, the same pair GitHub uses: cmark's `tagfilter`
  extension escapes dangerous tags (`script`, `iframe`, `style`, …), and the page carries a
  `default-src 'none'; script-src 'none'` CSP — so script is dead even if a tag slipped past the filter,
  and the page can't open a connection, a frame, or a font. The pane's own scripting (it swaps the
  rendered body in place on each edit, rather than reloading, to keep the scroll position) runs in
  `WKContentWorld.defaultClient`, which is exempt from the page's policy. `img-src` does allow `https:`,
  a deliberate hole so a README's build badges render; a remote image URL is all a document can leak.
- **The pane never navigates.** CSP governs neither where a page may go nor `form-action`, and
  `tagfilter` doesn't strip `<meta http-equiv="refresh">` — so a document could otherwise replace the
  preview with a live remote page inside the app window. The navigation delegate therefore *denies by
  default* (`MarkdownPreviewLink.route`): only a click the reader made routes anywhere — an in-page
  anchor scrolls, a web link goes to the browser, a link to a project file opens as a tab.
- **Local images are served by the app**, through a `steward-markdown:` URL scheme handler, because
  `WKWebView` refuses `file:` subresources of a page loaded from a string and the usual workaround would
  mean granting the web view read access to most of the disk. This replaced the `NetworkImage` loader
  workaround (f-181) entirely.
- **Nothing outside the workspace is reachable.** The handler serves only files under the workspace root
  (and only up to `maximumResourceBytes`), and link routing applies the same bound — so neither
  `![](../../../../etc/passwd)` nor `[fix me](/Users/me/.ssh/config)` resolves to anything.

`Tools/markdown-preview-test/README.md` is the manual harness — the rendering *decisions* are unit
tested (`MarkdownHTMLTests`, `MarkdownPreviewWebViewTests`, which drives a real web view headlessly),
so what's left there is what only an eye can judge.

**StewardX renders the preview differently, to the same rules.** markdown-it with GitHub's tag filter
replaces cmark-gfm. The page is a sandboxed `srcdoc` iframe with no `allow-scripts`, not a `WKWebView`, and
the parent window routes each click. Local images come from a `stewardx-markdown:` scheme in main, which
serves only image files under the workspace root. The app CSP (`frame-src blob:`) and main, which cancels every
subframe request except the PDF preview's, keep the frame from loading a page. An `about:` URL makes no request,
so the view puts the document back after one loads. Proved end to end in `stewardx/e2e/markdownPreview.spec.ts`.

## Terminal mouse behavior

Mouse **clicks and drags are not forwarded to programs running in the terminal** (e.g.
selecting a Claude Code menu item by clicking it does nothing — use the keyboard). This is
intentional, and it applies to any mouse-aware program, not just Claude Code: the mouse also
won't drive `vim` (`set mouse=a`), `tmux`, `htop`, or `less`. Use their keyboard controls.

**StewardX does the opposite.** xterm.js has no such bug, so mouse reporting stays on and a
mouse-aware program gets its clicks and drags. That takes the drag away from text selection, so
**hold ⌥ and drag to select** through such a program (`macOptionClickForcesSelection`), and a
selection is copied to the clipboard as you make it — no ⌘C needed. A plain shell needs no
modifier. Proved end to end in `stewardx/e2e/mouse.spec.ts`.

The trigger, for Steward, is a SwiftTerm 1.13 bug: it mis-encodes a button-less hover as a *left-button*
mouse event when a full-screen program enables any-event mouse tracking (DEC mode 1003), so
merely hovering over a menu option commits it. SwiftTerm's mouse encoding is `public`, not
`open`, and the bug can't be narrowed to only motion reporting from outside the library, so
mouse reporting is turned off entirely (`allowMouseReporting = false`) rather than forking
SwiftTerm. This app is keyboard-driven, so losing program mouse interaction is an acceptable
trade for never committing a choice by accident.

In exchange:

- **Hover** never commits a choice.
- **Click-drag** selects terminal text, including inside full-screen programs like Claude
  Code, and the selection now persists as new output streams in.
- **Scroll wheel** is still forwarded to mouse-tracking programs (handled separately).

> Implementation plan in progress.
