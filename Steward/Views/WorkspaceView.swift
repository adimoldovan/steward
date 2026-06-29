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

    /// The file currently selected in the browser, which the viewer placeholder reflects (and
    /// `FileViewerView` will preview in #10). Reset per workspace because this view is rebuilt
    /// with a fresh identity on every workspace switch (see `WorkspaceListView`).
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
    /// vertical split. The browser is live now (#9); the viewer is a placeholder until #10
    /// drops a `QLPreviewView` into the same slot, driven by the shared `selectedFile`.
    private var fileColumn: some View {
        VSplitView {
            FileBrowserView(root: workspaceRootURL, selection: $selectedFile)
                .frame(minHeight: 160)

            fileViewerPlaceholder
                .frame(minHeight: 100)
        }
    }

    /// The workspace root as a file URL, with any leading `~` expanded (PLAN.md, "Edge
    /// cases": expand `~` before any use).
    private var workspaceRootURL: URL {
        URL(fileURLWithPath: workspace.expandedPath, isDirectory: true)
    }

    /// Stand-in for the M3 file viewer (#10) so the split layout is visible now. Reflects the
    /// browser selection, proving selection is wired through end to end.
    private var fileViewerPlaceholder: some View {
        Group {
            if let selectedFile {
                VStack(spacing: 6) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.largeTitle)
                        .foregroundStyle(.secondary)
                    Text(selectedFile.lastPathComponent)
                        .font(.callout)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text("Preview coming in M3")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding()
            } else {
                ContentUnavailableView(
                    "No File Selected",
                    systemImage: "doc",
                    description: Text("Pick a file from the browser above.")
                )
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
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
