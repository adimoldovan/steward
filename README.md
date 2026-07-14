# Steward

Steward is a command center for AI-assisted projects. Each project opens as a single
**workspace** window that brings together everything you'd otherwise juggle across separate
apps — the AI agent's terminal, a shell, a file browser, and a code/text viewer — all rooted
at the project path. On top of that it adds its own instruments: workspace-defined actions
and controls that turn the window from a viewer into a control panel. macOS-only, personal use.

Built with SwiftUI + [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm).

## Known issues

- **No horizontal scroll in the code editor when word-wrap is off** ([#69](https://github.com/adimoldovan/steward/issues/69)) — an unfixed one-line upstream bug in CodeEditTextView 0.12.1 keeps the text view from growing past the viewport, so long lines can't be scrolled to. Fix deferred (would need a dependency fork); see the issue for details.
- **Diff view doesn't fold** — stock CodeEditSourceEditor 0.15.2's fold calculator crashes when the document grows *while it's mid-walk*, and `DiffPane` replaces its whole text on every git refresh (a growth that can land mid-walk). So the diff view installs `NoLineFoldProvider` and hides its ribbon. The editor (`EditorPane`) does fold — it's mounted only after the file has loaded (`FilePreviewPane` shows a spinner until then), so it binds an already-full buffer and the first fold walk sees a complete document, which is safe. Reproducers in `EditorFoldCalculatorTests`.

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

`Packages/CodeEditTextView` is a local, patched copy of [CodeEditTextView](https://github.com/CodeEditApp/CodeEditTextView) 0.12.1 (upstream commit `d7ac3f11f22ec2e820187acce8f3a3fb7aa8ddec`, so the vendored files can be diffed against that exact base). Steward pulls CodeEditTextView in transitively through CodeEditSourceEditor; because the local package shares its package identity, SPM resolves it in place of the remote 0.12.1. The patch is a one-line fix to the word-wrap typesetter ([f-132](https://app.fizzy.do/6186238/cards/132)): upstream drew each wrapped fragment past its own range, so the next visual row's leading word appeared duplicated, clipped, at the end of the current row. When bumping CodeEditSourceEditor, check whether the fix has shipped upstream and drop this vendored package if so.

## Terminal mouse behavior

Mouse **clicks and drags are not forwarded to programs running in the terminal** (e.g.
selecting a Claude Code menu item by clicking it does nothing — use the keyboard). This is
intentional, and it applies to any mouse-aware program, not just Claude Code: the mouse also
won't drive `vim` (`set mouse=a`), `tmux`, `htop`, or `less`. Use their keyboard controls.

The trigger is a SwiftTerm 1.13 bug: it mis-encodes a button-less hover as a *left-button*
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
