import SwiftUI

/// The detail view for a single workspace.
///
/// Layout follows PLAN.md "Architecture": an `HSplitView` whose right column is a
/// vertical split of two live terminals rooted at the same path — pane 1 auto-runs
/// `claude`, pane 2 is a free login shell. The left column is a placeholder for the
/// file browser/viewer arriving in M3.
///
/// The two `TerminalController`s are *not* owned by this view. They live in the
/// workspace's `WorkspaceSession`, retained by `TerminalSessionManager` keyed by
/// workspace id, so each terminal's `NSView` — and any running `claude` — survives this
/// detail view being torn down and rebuilt on a workspace switch (PLAN.md, "Critical
/// design point — terminal session lifetime"). The view merely looks the session up.
struct WorkspaceView: View {
    /// The workspace to show. The sidebar (#7) drives this; for now `StewardApp` passes a
    /// single hardcoded workspace.
    let workspace: Workspace

    /// The resolved session for `workspace`. Held in `@State` and populated from a `.task`
    /// rather than looked up in `body`: `session(for:)` lazily *creates and spawns* the
    /// session, which is a side effect that must not run during view-body evaluation (SwiftUI
    /// may evaluate `body` speculatively). The sidebar (#7) keys the detail by `workspace.id`,
    /// so switching workspaces builds a *fresh* `WorkspaceView` and this `.task` runs anew;
    /// the manager returns the cached session on a revisit, so `claude` keeps running. Keying
    /// the task on `workspace.id` too is belt-and-suspenders should that outer `.id()` ever go.
    @State private var session: WorkspaceSession?

    /// Tracks which pane (editor / claude / shell) holds keyboard focus so the active one is
    /// bordered and the rest dimmed. Owned here — the common ancestor of both the terminals and
    /// the editor column — and shared into both via `focus:`.
    @StateObject private var paneFocus = PaneFocusModel()

    var body: some View {
        // Three columns left-to-right: file browser, file viewer, terminals. The browser and
        // viewer sit side by side (viewer to the right of the browser as the 3rd column overall)
        // rather than stacked, so opened files preview alongside the tree. `WorkspaceSplit` owns
        // the `FileSystemWatcher` and the open-file `FileTabs` driving both file columns; its
        // `.id(root)` ties their lifetime to the path.
        WorkspaceSplit(root: workspaceRootURL, workspaceID: workspace.id, focus: paneFocus) {
            terminalColumn
        }
        .id(workspaceRootURL)
        .onAppear { paneFocus.start() }
        .onDisappear { paneFocus.stop() }
        .task(id: workspace.id) {
            // Skip spawning the workspace's shells under UI testing — the file-browser tests
            // don't need them, and launching `claude`/login shells on every run is slow and noisy.
            guard ProcessInfo.processInfo.environment["STEWARD_UI_TESTING"] == nil else { return }
            session = TerminalSessionManager.shared.session(for: workspace)
        }
    }

    /// The two terminal panes, once the session has been resolved. Shows nothing for the
    /// single frame before `.task` runs on first appearance.
    @ViewBuilder
    private var terminalColumn: some View {
        if let session {
            // Per-workspace autosave so each workspace remembers its own claude/shell split height
            // across switches and restarts (issue #26). Equal weights → an even split by default.
            SplitView(
                axis: .vertical,
                autosaveName: "steward.terminals.\(workspace.id)",
                panes: [
                    SplitView.Pane(minThickness: 120) {
                        LabeledTerminalPane(title: "claude", controller: session.claude)
                            .paneHighlight(.claude, focus: paneFocus)
                            .onAppear { paneFocus.register(session.claude.terminalView, as: .claude) }
                    },
                    SplitView.Pane(minThickness: 120) {
                        LabeledTerminalPane(title: "shell", controller: session.shell)
                            .paneHighlight(.shell, focus: paneFocus)
                            .onAppear { paneFocus.register(session.shell.terminalView, as: .shell) }
                    },
                ]
            )
        } else {
            Color.clear
        }
    }

    /// The workspace root as a file URL, with any leading `~` expanded (PLAN.md, "Edge
    /// cases": expand `~` before any use).
    private var workspaceRootURL: URL {
        URL(fileURLWithPath: workspace.expandedPath, isDirectory: true)
    }
}

/// The whole-workspace horizontal split: file browser, then file viewer, then the terminals
/// column (supplied by the caller). The browser and viewer are independent columns side by
/// side — viewer to the right of the browser — rather than a vertical stack.
///
/// Owns the live `FileSystemWatcher` (#11) on the workspace root and the open-file `FileTabs`,
/// both as `@StateObject`s created once for this view's identity and torn down with it. Forwards
/// the watcher's change signals to both file columns: the browser rebuilds its tree when
/// `changeCount` advances, and the viewer reloads the active file's preview when a `fileChanges`
/// batch names it. The shared `tabs` lets a browser click open a file the viewer then previews.
/// Holding both here keeps `WorkspaceView` free of their lifecycle while letting browser and
/// viewer be peer columns.
private struct WorkspaceSplit<Terminals: View>: View {
    let root: URL
    /// The workspace id, used to key the per-workspace column-width autosave (issue #26).
    let workspaceID: String
    /// Shared active-pane focus tracker, forwarded to the editor column (for its highlight and
    /// view registration). The terminals register themselves up in `WorkspaceView`.
    let focus: PaneFocusModel
    private let terminals: Terminals

    /// The watcher for `root`. Built in the `@StateObject` initializer (once per identity) so a
    /// body re-evaluation never restarts the FSEvents stream.
    @StateObject private var watcher: FileSystemWatcher

    /// The files open as tabs, shared between browser and viewer. Reset with this view's identity,
    /// so switching workspace (or root) starts with no tabs open.
    @StateObject private var tabs = FileTabs()

    /// The editable buffers behind the open tabs. Held alongside `tabs` so a tab's edits and dirty
    /// state live as long as the tab, and reset with the workspace.
    @StateObject private var documents = FileDocumentStore()

    init(root: URL, workspaceID: String, focus: PaneFocusModel, @ViewBuilder terminals: () -> Terminals) {
        self.root = root
        self.workspaceID = workspaceID
        self.focus = focus
        self.terminals = terminals()
        self._watcher = StateObject(wrappedValue: FileSystemWatcher(root: root))
    }

    var body: some View {
        // Per-workspace autosave so column widths persist across workspace switches and restarts
        // (issue #26). Default weights give the browser the narrow first column and split the rest
        // evenly between the viewer and the terminals, so those two start at equal widths.
        SplitView(
            axis: .horizontal,
            autosaveName: "steward.columns.\(workspaceID)",
            panes: [
                SplitView.Pane(minThickness: 180, weight: 1) {
                    // The left column is itself split vertically: the file tree on top, the git
                    // changed-files pane below (#28). Per-workspace autosave so its divider height
                    // persists like the others (#26); the tree gets the larger default share.
                    SplitView(
                        axis: .vertical,
                        autosaveName: "steward.browser.\(workspaceID)",
                        panes: [
                            SplitView.Pane(minThickness: 120, weight: 2) {
                                FileBrowserView(
                                    root: root,
                                    activeURL: $tabs.activeURL,
                                    onOpen: openInPreview,
                                    onOpenInNewTab: { tabs.openInNewTab($0) },
                                    changeToken: watcher.changeCount
                                )
                            },
                            SplitView.Pane(minThickness: 100, weight: 1) {
                                ChangedFilesView(
                                    root: root,
                                    onOpenDiff: openDiffInPreview,
                                    changeToken: watcher.changeCount
                                )
                            },
                        ]
                    )
                },
                SplitView.Pane(minThickness: 240, weight: 2) {
                    FileViewerView(
                        tabs: tabs,
                        documents: documents,
                        changeToken: watcher.changeCount,
                        fileChanges: watcher.fileChanges,
                        focus: focus
                    )
                    // Highlight spans the whole viewer column, but only the *text editor* registers
                    // as the `.editor` pane (FileViewerView.swift). So this column dims when a
                    // terminal is active, yet only lights its own border when a text file is focused —
                    // a QuickLook preview or empty state can be dimmed but never becomes the active
                    // pane. Intentional: "editor pane".
                    .paneHighlight(.editor, focus: focus)
                },
                SplitView.Pane(minThickness: 360, weight: 2) {
                    terminals
                },
            ]
        )
    }

    /// Open `url` in the viewer's reusable preview tab — the file browser's single-click action.
    private func openInPreview(_ url: URL) {
        cleanUp(displaced: tabs.open(url))
    }

    /// Open a changed file's diff in the viewer's reusable preview tab (#37) — the changed-files
    /// pane's single-click action. Shares the one preview slot with `openInPreview`, so opening a
    /// diff and opening a file replace each other there.
    private func openDiffInPreview(_ source: DiffSource) {
        cleanUp(displaced: tabs.openDiff(source))
    }

    /// Drop the buffer of the content displaced from the preview slot, so browsing doesn't
    /// accumulate `FileDocument`s indefinitely. Only file tabs have a buffer (a diff tab holds
    /// none), and a *dirty* displaced buffer is kept — unsaved edits in a preview tab survive
    /// opening another file and are still there if it's reopened.
    private func cleanUp(displaced: FileTabs.Content?) {
        guard case .file(let url) = displaced, !documents.document(for: url).isDirty else { return }
        documents.forget(url)
    }
}

/// A single terminal pane with a header showing its name, a running-status dot, and
/// restart / stop-start controls (PLAN.md calls for explicit per-pane restart and
/// stop/close). Renders the live terminal, or the controller's startup error if the
/// workspace path is invalid.
private struct LabeledTerminalPane: View {
    let title: String
    @ObservedObject var controller: TerminalController

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            content
        }
        .frame(minHeight: 120)
    }

    private var header: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor)
                .frame(width: 7, height: 7)
            Text(title)
                .font(.callout.weight(.semibold))
            Spacer()
            Button(action: controller.restart) {
                Image(systemName: "arrow.clockwise")
            }
            .help("Restart this terminal")
            .accessibilityLabel("Restart \(title) terminal")

            Button(action: toggleRunning) {
                Image(systemName: controller.isRunning ? "stop.fill" : "play.fill")
            }
            .help(controller.isRunning ? "Stop this terminal" : "Start this terminal")
            .accessibilityLabel("\(controller.isRunning ? "Stop" : "Start") \(title) terminal")
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(.bar)
    }

    /// Green when running, yellow when the path is invalid, gray when stopped.
    private var statusColor: Color {
        if controller.startupError != nil { return .yellow }
        return controller.isRunning ? .green : .secondary
    }

    @ViewBuilder
    private var content: some View {
        if let error = controller.startupError {
            VStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle")
                    .foregroundStyle(.yellow)
                Text(error)
                    .font(.callout)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
            }
            .padding()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            TerminalPaneView(controller: controller)
        }
    }

    private func toggleRunning() {
        if controller.isRunning {
            controller.stop()
        } else {
            controller.start()
        }
    }
}
