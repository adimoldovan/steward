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

    /// The file currently selected in the browser, which `FileViewerView` previews. Reset per
    /// workspace because this view is rebuilt with a fresh identity on every workspace switch
    /// (see `WorkspaceListView`).
    @State private var selectedFile: URL?

    var body: some View {
        HSplitView {
            fileColumn
                .frame(minWidth: 180, idealWidth: 240, maxWidth: 360)

            terminalColumn
                .frame(minWidth: 480)
        }
        .task(id: workspace.id) {
            session = TerminalSessionManager.shared.session(for: workspace)
        }
    }

    /// The two terminal panes, once the session has been resolved. Shows nothing for the
    /// single frame before `.task` runs on first appearance.
    @ViewBuilder
    private var terminalColumn: some View {
        if let session {
            VSplitView {
                LabeledTerminalPane(title: "claude", controller: session.claude)
                LabeledTerminalPane(title: "shell", controller: session.shell)
            }
        } else {
            Color.clear
        }
    }

    /// The left column (PLAN.md "Architecture"): the file browser over the file viewer in a
    /// vertical split, kept live by a `FileSystemWatcher` on the workspace root (#11). Split
    /// into `FileColumn` so that watcher can be a `@StateObject` whose lifetime is tied to this
    /// workspace's view identity — it starts on first open and stops when the user navigates
    /// away (no point watching an unviewed workspace).
    private var fileColumn: some View {
        // `.id(root)` ties `FileColumn`'s identity — and so its `@StateObject` watcher — to the
        // path. `WorkspaceView` is already rebuilt per `workspace.id`, so today `root` is constant
        // for a given instance; this makes a root change rebuild the watcher rather than leaving it
        // bound to the old path (which would desync from `FileBrowserView`, which follows `root`).
        FileColumn(root: workspaceRootURL, selection: $selectedFile)
            .id(workspaceRootURL)
    }

    /// The workspace root as a file URL, with any leading `~` expanded (PLAN.md, "Edge
    /// cases": expand `~` before any use).
    private var workspaceRootURL: URL {
        URL(fileURLWithPath: workspace.expandedPath, isDirectory: true)
    }
}

/// The file browser over the file viewer, with a live `FileSystemWatcher` (#11) on the
/// workspace root driving both. Owns the watcher as a `@StateObject` — created once for this
/// view's identity and torn down with it — and forwards its change signals down: the browser
/// rebuilds its tree when `changeCount` advances, and the viewer reloads the open file's
/// preview when a `fileChanges` batch names it. A thin wrapper around the split so
/// `WorkspaceView` stays free of the watcher's lifecycle.
private struct FileColumn: View {
    let root: URL
    @Binding var selection: URL?

    /// The watcher for `root`. Built in the `@StateObject` initializer (once per identity) so a
    /// body re-evaluation never restarts the FSEvents stream.
    @StateObject private var watcher: FileSystemWatcher

    init(root: URL, selection: Binding<URL?>) {
        self.root = root
        self._selection = selection
        self._watcher = StateObject(wrappedValue: FileSystemWatcher(root: root))
    }

    var body: some View {
        VSplitView {
            FileBrowserView(root: root, selection: $selection, changeToken: watcher.changeCount)
                .frame(minHeight: 160)

            FileViewerView(
                file: selection,
                changeToken: watcher.changeCount,
                fileChanges: watcher.fileChanges
            )
            .frame(minHeight: 100)
        }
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
