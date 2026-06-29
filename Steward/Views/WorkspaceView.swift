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

            cachingValidationReadout
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(.background)
    }

    /// M1 caching-validation readout (temporary; removed with the toggle in M2).
    /// After "Recreate terminal views" forces a SwiftUI rebuild, this confirms
    /// `makeNSView` re-ran (the vend count climbs past its initial value) yet handed back
    /// the same cached `NSView` for both panes — the retained-NSView guarantee. The claude
    /// pane's still-green status dot proving the process survived completes the check.
    @ViewBuilder
    private var cachingValidationReadout: some View {
        // Only a pane that actually vended a view has something to attest to: a pane
        // showing its startup-error branch never calls makeNSView, leaving its default
        // `reusedSameInstance == true` — which must not read as a passing verdict.
        let bothVended = claude.viewVendCount > 0 && shell.viewVendCount > 0
        let cachingHeld = claude.reusedSameInstance && shell.reusedSameInstance
        VStack(spacing: 4) {
            Text("makeNSView vended — claude ×\(claude.viewVendCount), shell ×\(shell.viewVendCount)")
                .foregroundStyle(.secondary)
                .monospacedDigit()
            // Claim a verdict only once the user has actually pressed Recreate (token != 0,
            // robust to the wrapping increment) and both panes have vended. A vend count
            // above 1 can also come from window restoration or AppKit re-hosting, so the
            // count alone wouldn't prove the toggle exercised the rebuild path.
            if paneRecreationToken != 0 && bothVended {
                Label(
                    cachingHeld
                        ? "Same terminal instances reused after recreation"
                        : "A new terminal instance appeared — caching broke",
                    systemImage: cachingHeld ? "checkmark.seal.fill" : "xmark.octagon.fill"
                )
                .foregroundStyle(cachingHeld ? .green : .red)
            }
        }
        .font(.caption)
        .multilineTextAlignment(.center)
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
