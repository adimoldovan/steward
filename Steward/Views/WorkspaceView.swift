import SwiftUI

/// M1: the detail view for a single, hardcoded workspace.
///
/// Layout follows PLAN.md "Architecture": an `HSplitView` whose right column is a
/// vertical split of two live terminals rooted at the same path — pane 1 auto-runs
/// `claude`, pane 2 is a free login shell. The left column is a placeholder for the
/// file browser/viewer arriving in M3.
///
/// The two `TerminalController`s are held as `@StateObject`s so each terminal's
/// `NSView` — and any running `claude` — is retained across SwiftUI view recreation
/// (PLAN.md "Critical design point — terminal session lifetime"). M2 moves this
/// ownership into a `TerminalSessionManager` keyed by workspace id.
struct WorkspaceView: View {
    /// M1: one hardcoded workspace path. Replaced by the workspace store in M2.
    /// Tilde-expanded by `TerminalController`.
    private static let hardcodedPath = "~/code/ghcom/adimoldovan/steward"

    @StateObject private var claude = TerminalController(
        path: WorkspaceView.hardcodedPath,
        command: "claude"
    )
    @StateObject private var shell = TerminalController(
        path: WorkspaceView.hardcodedPath
    )

    /// Bumping this changes the terminal column's `.id`, forcing SwiftUI to tear
    /// down and recreate the `TerminalPaneView`s. Used by the M1 caching-validation
    /// control below; remove in M2 once the session manager owns this guarantee.
    @State private var paneRecreationToken = 0

    var body: some View {
        HSplitView {
            fileColumnPlaceholder
                .frame(minWidth: 180, idealWidth: 240, maxWidth: 360)

            VSplitView {
                LabeledTerminalPane(title: "claude", controller: claude)
                LabeledTerminalPane(title: "shell", controller: shell)
            }
            // Recreating this subtree must return the *same* cached terminal NSViews
            // (claude keeps running) — the retained-NSView bet M1 exists to prove.
            .id(paneRecreationToken)
            .frame(minWidth: 480)
        }
    }

    /// Stand-in for the M3 file browser + viewer so the split layout is visible now.
    private var fileColumnPlaceholder: some View {
        VStack(spacing: 12) {
            VStack(spacing: 6) {
                Image(systemName: "folder")
                    .font(.largeTitle)
                    .foregroundStyle(.secondary)
                Text("File browser")
                    .font(.callout)
                Text("Coming in M3")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            // Temporary M1 affordance: prove terminals survive SwiftUI view recreation.
            Button("Recreate terminal views") {
                paneRecreationToken &+= 1
            }
            .help("M1 check: tear down and rebuild the terminal panes — the running "
                + "claude session should survive (retained-NSView caching).")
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
