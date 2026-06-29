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
└── Detail: WorkspaceView (HSplitView)
    ├── Left column (VSplitView)
    │   ├── FileBrowserView          (lazy file tree, FileManager/OutlineGroup)
    │   └── FileViewerView           (QLPreviewView, selected file)
    └── Right column (VSplitView)
        ├── TerminalPane "claude"    (LocalProcessTerminalView, auto-runs claude)
        └── TerminalPane "shell"     (LocalProcessTerminalView, free shell)
```

### Core building blocks (verified)
- **Terminals:** `SwiftTerm.LocalProcessTerminalView` (AppKit `NSView` over a pty) wrapped
  in `NSViewRepresentable`. Runs real processes — `claude` behaves exactly as in iTerm2.
  Added via SPM: `https://github.com/migueldeicaza/SwiftTerm`.
- **File viewer:** `QLPreviewView` (QuickLookUI) wrapped in `NSViewRepresentable` — renders
  markdown/code/PDF/images natively, no custom rendering.
- **File browser:** SwiftUI `OutlineGroup`/`List` over a `FileNode` model built lazily from
  `FileManager`; skip `.git`, `node_modules`, etc. Selecting a file drives the viewer.

### Critical design point — terminal session lifetime
Terminals must **survive workspace switches** so `claude` keeps running when you navigate
away and back. SwiftUI recreates views freely, so the `NSView` terminal instances must be
**retained outside the view tree**.

- `TerminalSessionManager` (singleton/`ObservableObject`) keyed by workspace id holds the
  two `LocalProcessTerminalView` instances, created lazily on first open.
- `NSViewRepresentable.makeNSView` returns the cached instance instead of constructing one.
- Explicit "restart session" controls per pane.

### Workspace config
Hand-editable JSON at `~/.config/steward/workspaces.json` (developer-friendly; readable
once sandbox is off). Loaded/saved by a `WorkspaceStore` (`ObservableObject`) supporting
add / remove / reorder.

```json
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
- Spawn the user's `$SHELL` as a **login interactive** shell with `cwd = workspace.path`
  so PATH/env match the user's terminal (Claude on PATH).
- Claude pane: after the shell starts, send `claude\n` (configurable via `claudeCommand`).
  Using a real shell means that if Claude exits, a usable prompt remains.
- Free pane: just the login shell in the workspace path.

### External-app bridges (keep, even though embedding)
Toolbar actions so the in-app viewer handles quick looks while real editing still jumps out:
- **Open in VS Code** → `code <path>` (requires the `code` CLI installed).
- **Open in Obsidian** → `obsidian://open?path=<encoded>` (for `vault` type).
- **Open in TextMate** → `mate <path>`; **Reveal in Finder**; **Open external iTerm2 here**.

### Keyboard shortcuts
`⌘1..9` select workspace; a shortcut to toggle focus between the two terminals; standard
window/quit. Implemented via SwiftUI `Commands` / `NSEvent` monitor (SwiftTerm captures
keystrokes, so app-level shortcuts must be registered above the terminal).

## Project setup

- `git init` (repo is currently empty, non-git).
- **XcodeGen** (`project.yml` → generated `.xcodeproj`, gitignored) so the project
  definition stays text-based, diffable, and Claude-editable — avoids hand-editing
  `.pbxproj`. (Fallback: a plain committed `.xcodeproj` if XcodeGen is unwanted.)
- macOS App target, SwiftUI lifecycle, deployment target current macOS.
- **Disable App Sandbox** in entitlements (required by SwiftTerm for shell/file access).
  App is locally/ad-hoc signed; note first-launch Gatekeeper may need right-click→Open.
- SPM dependency: SwiftTerm. QuickLook is a system framework (no dep).

## Build milestones (risk-first ordering)

1. **M1 — Prove the hard part.** Scaffold (XcodeGen + SwiftTerm + sandbox off). One
   hardcoded workspace; render **two live embedded terminals**, pane 1 auto-running
   `claude`, pane 2 a free shell, both in the workspace path.
2. **M2 — Workspaces.** `WorkspaceStore` + JSON config; sidebar list with selection;
   add/remove/reorder; `TerminalSessionManager` caching so sessions survive switches.
3. **M3 — Files.** Lazy file browser + `QLPreviewView` viewer wired to selection.
4. **M4 — Polish.** External-app bridges, `⌘1..9`/focus shortcuts, persisted UI state
   (last workspace, window size, split positions), sidebar status indicators.

## Key files (to be created)
- `project.yml`, `.gitignore`
- `Steward/StewardApp.swift` (app + `Commands`)
- `Steward/Models/Workspace.swift`, `Steward/Stores/WorkspaceStore.swift`
- `Steward/Terminal/TerminalSessionManager.swift`, `Steward/Terminal/TerminalPaneView.swift`
- `Steward/Files/FileBrowserView.swift`, `Steward/Files/FileViewerView.swift`
- `Steward/Views/WorkspaceListView.swift`, `Steward/Views/WorkspaceView.swift`
- `Steward/Services/ExternalApps.swift`
- `Steward/Steward.entitlements` (sandbox disabled)

## Verification (end-to-end)
1. `xcodegen generate` then `xcodebuild -scheme Steward build` (and/or open in Xcode, ⌘R).
2. Add a workspace pointing at the Steward repo itself.
3. Confirm: pane 1 launches `claude` in the workspace path; pane 2 is a usable shell;
   running a long command in pane 2 works.
4. File tree lists files (no `.git`/`node_modules`); clicking a `.md`/image/PDF previews it.
5. Switch to another workspace and back → **Claude is still running** (session survived).
6. "Open in VS Code" opens the folder; Obsidian opens for a `vault` workspace.
7. `⌘1..9` switches workspaces; relaunch app → last workspace + layout restored.

## Open defaults (chosen; easy to revisit)
- In-app viewer is **read-only QuickLook**; real editing happens via the external-app
  buttons (matches "file viewer"). Can add inline text editing later if desired.
- Config at `~/.config/steward/`; XcodeGen for project generation.
