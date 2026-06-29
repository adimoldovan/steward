# Steward — a native macOS command center for AI projects

## Context

The user juggles many projects ("workspaces") scattered across apps, windows, and tabs:
iTerm2 tabs running Claude Code, VS Code for code projects, Obsidian for doc vaults,
TextMate/VS Code for misc files. Each project realistically needs **two** terminal
sessions in the same path (one for Claude, one free for the user's own commands) plus a
way to browse/view files. Switching between projects means manually re-creating this
scattered layout every time.

**Goal:** one fast, reliable, mac-only SwiftUI app. A sidebar lists all workspaces;
selecting one shows a unified view — **two embedded live terminals** (1 auto-running
`claude`, 1 free shell) + a **file browser and file viewer** — all rooted at the
workspace path. Personal use only; no portability needed. Minimize long-term maintenance.

**Decisions already made (with the user):**
- **Embed everything in one window** (not orchestrate external apps).
- **Standalone window** launcher (sidebar list of workspaces → detail view).
- **Native Swift / SwiftUI**, macOS only.

## Architecture

```
NavigationSplitView
├── Sidebar: WorkspaceListView      (all workspaces, status dot, type badge, ⌘1..9)
└── Detail: WorkspaceView (HSplitView, three columns)
    ├── FileBrowserView              (lazy file tree, FileManager/OutlineGroup)
    ├── FileViewerView               (tabbed editor: SourceEditor for text,
    │                                 QLPreviewView fallback for images/PDFs/binaries)
    └── Terminal column (VSplitView)
        ├── TerminalPane "claude"    (LocalProcessTerminalView, auto-runs claude)
        └── TerminalPane "shell"     (LocalProcessTerminalView, free shell)
```

### Core building blocks (verified)
- **Terminals:** `SwiftTerm.LocalProcessTerminalView` (AppKit `NSView` over a pty) wrapped
  in `NSViewRepresentable`. Runs real processes — `claude` behaves exactly as in iTerm2.
  Added via SPM: `https://github.com/migueldeicaza/SwiftTerm`.
- **File viewer/editor:** an editable, syntax-highlighting `SourceEditor`
  (`CodeEditSourceEditor`, the editor component from the CodeEdit app; added via SPM) for text
  files — Cmd-S saves, tree-sitter highlighting by detected language, per-tab buffers and dirty
  state. Non-text content (images/PDF/binaries) falls back to `QLPreviewView` (QuickLookUI)
  wrapped in `NSViewRepresentable`, which renders those natively.
- **File browser:** SwiftUI `OutlineGroup`/`List` over a `FileNode` model built lazily from
  `FileManager`; skip `.git`, `node_modules`, etc. Single-click opens a file in the reusable
  preview tab; double-click pins it as a new tab.
- **Live refresh:** a file-system watcher (FSEvents or a `DispatchSource` vnode/path monitor
  on the workspace root) refreshes the tree as Claude creates/edits/deletes files, and
  reconciles open editor buffers when files change on disk — reloading *clean* buffers in place
  while leaving buffers with unsaved edits untouched (no clobbering). Otherwise the browser and
  editor go stale within seconds, and watching files Claude touches is the whole point.

### Critical design point — terminal session lifetime
Terminals must **survive workspace switches** so `claude` keeps running when you navigate
away and back. SwiftUI recreates views freely, so the `NSView` terminal instances must be
**retained outside the view tree**.

- `TerminalSessionManager` (singleton/`ObservableObject`) keyed by workspace id holds the
  two `LocalProcessTerminalView` instances, created lazily on first open.
- `NSViewRepresentable.makeNSView` returns the cached instance instead of constructing one.
- Explicit **restart** and **stop/close** controls per pane — close releases the pty +
  `claude` process to reclaim resources, not just restart.
- Otherwise sessions are retained indefinitely, so N open workspaces = 2 ptys + a live
  `claude` each, running in the background (CPU, memory, ongoing token use). The sidebar
  status dot reflects **running vs. stopped** so background sessions stay visible; an
  idle-eviction policy is optional.

### Workspace config
Hand-editable JSON at `~/.config/steward/workspaces.json` (developer-friendly; readable
once sandbox is off). Loaded/saved by a `WorkspaceStore` (`ObservableObject`) supporting
add / remove / reorder.

Parsed with `JSONSerialization` using `.json5Allowed` (macOS 12+) so the file may contain
`//` comments and trailing commas — plain `JSONDecoder` rejects both, which would otherwise
break hand-editing. `path` may use `~` (expanded via `expandingTildeInPath` before use).
Because both the app and a hand-edit can write this file, either watch it and reload on
external change, or treat hand-edits as "app closed only" so the app never clobbers them.

```json5
{
  "workspaces": [
    {
      "id": "steward",
      "name": "Steward",
      "path": "~/code/ghcom/adimoldovan/steward",
      "type": "code",            // code | vault | docs | misc
      "claudeCommand": "claude", // optional override
      "editor": "vscode"         // optional: vscode | obsidian | textmate | none
    }
  ]
}
```

### Launching processes correctly
- Spawn the user's `$SHELL` as a **login interactive** shell via
  `startProcess(executable: shell, args: ["-l", "-i"], currentDirectory: workspace.path)`
  so PATH/env match the user's terminal (Claude on PATH). Login shells **inherit** this cwd
  (they don't auto-`cd` to `$HOME`), so no `cd` keystroke is needed.
- Claude pane: once the shell is ready (on the process-launched callback, not immediately
  after `startProcess`), send `claude\n` (configurable via `claudeCommand`) — this only
  launches the command; the directory is already set. Using a real shell means that if
  Claude exits, a usable prompt remains.
- Free pane: just the login shell in the workspace path.

### External-app bridges (keep, even though embedding)
Toolbar actions so files can still jump out to a full editor when the in-app editor isn't enough:
- **Open in VS Code** → `code <path>` (requires the `code` CLI installed).
- **Open in Obsidian** → `obsidian://open?path=<encoded>` (for `vault` type).
- **Open in TextMate** → `mate <path>`; **Reveal in Finder**; **Open external iTerm2 here**.

### Keyboard shortcuts
`⌘1..9` select workspace; a shortcut to toggle focus between the two terminals; standard
window/quit. Implemented via SwiftUI `Commands` / `NSEvent` monitor (SwiftTerm captures
keystrokes, so app-level shortcuts must be registered above the terminal).

### Edge cases & failure handling
Fail gracefully (personal app, but these are the common silent breakers):
- Workspace `path` missing / not a directory → inline error in the detail view; don't spawn.
- `claude` not on `PATH` → the shell prints its own "command not found" and the pane stays a
  usable prompt (free, since we launch via the shell); `claudeCommand` can be an absolute path.
- Shell spawn failure → surface it in the pane rather than crashing.
- Malformed `workspaces.json` → surface the parse error, keep the app usable, and **do not
  overwrite** the file (avoid clobbering hand-edits).
- `~`-prefixed paths → expand via `expandingTildeInPath` before any use.

## Project setup

- Repo is **already a git repo** (`main`, with a remote) — no `git init` needed; the
  Swift/Xcode `.gitignore` is in place.
- **XcodeGen** (`project.yml` → generated `.xcodeproj`, gitignored) so the project
  definition stays text-based, diffable, and Claude-editable — avoids hand-editing
  `.pbxproj`. (Fallback: a plain committed `.xcodeproj` if XcodeGen is unwanted.)
- macOS App target, SwiftUI lifecycle, deployment target current macOS.
- **Disable App Sandbox** in entitlements (required by SwiftTerm for shell/file access).
  Even unsandboxed, macOS still gates `~/Documents`, `~/Desktop`, `~/Downloads`, and external
  volumes behind TCC consent prompts — relevant for `vault`/`docs` workspaces living there;
  `~/code` paths are unaffected.
- App is locally/ad-hoc signed. Locally built/run apps aren't quarantined, so the
  right-click→Open Gatekeeper step is only needed if the app is moved via a quarantining
  channel (download/AirDrop).
- SPM dependencies (all pinned to tagged versions in `project.yml`): **SwiftTerm** (its API has
  evolved, e.g. the newer Subprocess path); **CodeEditSourceEditor** + **CodeEditLanguages** for
  the code editor. To fully lock resolution, un-ignore and commit `Package.resolved` (currently
  in `.gitignore`). QuickLook is a system framework (no dep). Note: CLI `xcodebuild` needs
  `-skipPackagePluginValidation` because CodeEditSourceEditor bundles a SwiftLint build-tool
  plugin; the Xcode GUI shows a one-time trust prompt instead.

## Build milestones (risk-first ordering)

1. **M1 — Prove the hard part.** Scaffold (XcodeGen + SwiftTerm + sandbox off). One
   hardcoded workspace; render **two live embedded terminals**, pane 1 auto-running
   `claude`, pane 2 a free shell, both in the workspace path. **Validate the caching bet
   here too:** a manual toggle that tears down and recreates the SwiftUI view must return the
   *same* terminal instance (Claude keeps running) — proving the retained-`NSView` pattern
   before M2 builds the store on it.
2. **M2 — Workspaces.** `WorkspaceStore` + JSON config; sidebar list with selection;
   add/remove/reorder; `TerminalSessionManager` caching so sessions survive switches.
3. **M3 — Files.** Lazy file browser + tabbed editor (`SourceEditor` for text, `QLPreviewView`
   fallback for non-text) wired to selection, plus a file-system watcher that refreshes the tree
   and reconciles open buffers on disk changes.
4. **M4 — Polish.** External-app bridges, `⌘1..9`/focus shortcuts, persisted UI state
   (last workspace, window size, split positions), sidebar status indicators.

## Key files (to be created)
- `project.yml` (`.gitignore` already present)
- `Steward/StewardApp.swift` (app + `Commands`)
- `Steward/Models/Workspace.swift`, `Steward/Stores/WorkspaceStore.swift`
- `Steward/Terminal/TerminalSessionManager.swift`, `Steward/Terminal/TerminalPaneView.swift`
- `Steward/Files/FileBrowserView.swift`, `Steward/Files/FileViewerView.swift`,
  `Steward/Files/FileSystemWatcher.swift`
- `Steward/Views/WorkspaceListView.swift`, `Steward/Views/WorkspaceView.swift`
- `Steward/Services/ExternalApps.swift`
- `Steward/Steward.entitlements` (sandbox disabled)
- `StewardTests/` — unit tests for `WorkspaceStore` (JSON round-trip) and `FileNode` tree
  building (the pure-logic parts most likely to break silently)

## Verification (end-to-end)
1. `xcodegen generate` then `xcodebuild -scheme Steward build` (and/or open in Xcode, ⌘R).
2. Add a workspace pointing at the Steward repo itself.
3. Confirm: pane 1 launches `claude` in the workspace path; pane 2 is a usable shell;
   running a long command in pane 2 works.
4. File tree lists files (no `.git`/`node_modules`); clicking a `.md`/image/PDF previews it.
   Create/delete a file from a terminal → the tree updates live; editing the open file
   refreshes the preview.
5. Switch to another workspace and back → **Claude is still running** (session survived).
6. "Open in VS Code" opens the folder; Obsidian opens for a `vault` workspace.
7. `⌘1..9` switches workspaces; relaunch app → last workspace + layout restored.

## Open defaults (chosen; easy to revisit)
- In-app **editing** of text files via `CodeEditSourceEditor` (Cmd-S to save), with a
  **read-only QuickLook** fallback for non-text content; the external-app buttons remain for
  jumping to a full editor. (Originally planned as read-only QuickLook only; upgraded to an
  editable in-app editor.)
- Config at `~/.config/steward/`; XcodeGen for project generation.
