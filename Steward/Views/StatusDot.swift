import SwiftUI

/// The small colored status dot used across the app — a filled circle with a VoiceOver label. Extracted
/// so the sidebar rows (`WorkspaceRow`, `WorktreeRow`) and the terminal pane header draw one consistent
/// dot instead of three ad-hoc `Circle().fill().frame().accessibilityLabel()` copies that had drifted on
/// size. The color is supplied by the caller, since each context maps its own state to a color (workspace
/// attention vs. terminal startup error); only the rendering is shared.
struct StatusDot: View {
    let color: Color
    let label: String

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: 8, height: 8)
            .accessibilityLabel(label)
    }
}

/// The running-status a sidebar row's dot conveys, resolved from the shared session manager for a
/// workspace id. `WorkspaceRow` and `WorktreeRow` computed identical `isRunning`/`needsAttention` plus the
/// same color/label mapping; this holds that logic once so the two rows can't drift. Attention (orange)
/// wins — it's the state the user must act on (#33) — then green while a pane runs in the background, gray
/// when stopped or never opened.
@MainActor
struct WorkspaceStatus {
    let isRunning: Bool
    let needsAttention: Bool

    init(id: Workspace.ID, sessions: TerminalSessionManager) {
        isRunning = sessions.runningWorkspaceIDs.contains(id)
        needsAttention = sessions.attentionWorkspaceIDs.contains(id)
    }

    var color: Color {
        if needsAttention { return .orange }
        return isRunning ? .green : Color.secondary.opacity(0.5)
    }

    /// VoiceOver description matching `color`: attention wins, then running/stopped.
    var label: String {
        if needsAttention { return "Needs attention" }
        return isRunning ? "Running" : "Stopped"
    }
}
